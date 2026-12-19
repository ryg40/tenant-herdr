-- scratch.lua: the space's persistent scratch page, autosave, external-change handling, and quit rules.
--
-- Activated only when $TENANT_EDITOR_SCRATCH holds an absolute file path matching the scratch naming
-- rule whose leaf file is not a symbolic link, non-regular file, or multi-hard-link file (a symlink
-- for the scratch folder itself is allowed).
--   - Opens the scratch page at startup (after session.lua loads the previous session's files).
--   - Owns all writes to the scratch path via a buffer-local BufWriteCmd (plus global pre-write
--     target guards), validating target safety and content digest for any file size.
--   - Autosaves only the scratch page: 1 s after the last change, on BufLeave, and on VimLeavePre.
--   - Detaches renamed buffers (:saveas / :file) so autosave never writes to another file.
--   - Forwards explicit copies (:w other) without modifying scratch conflict state or timers.
--   - Reloads clean scratch buffers when changed externally; stops autosave and warns on conflict.
--   - In the last non-floating window, :q/:wq/:x/ZZ/:q!/ZQ never end Neovim:
--       * On another file: closes the file and shows scratch (:q with unsaved changes raises E37).
--       * On the scratch page: saves (unless in conflict or refused), keeps Neovim alive, and
--         bumps scratch.hide when saved cleanly.
--   - Splits close normally; :qa/:qa!/:wqa/:xa/:cq end Neovim normally.
local M = {}
local api, fn, uv = vim.api, vim.fn, vim.uv
local state = require("tenant_editor.state")

local AUTOSAVE_MS = 1000
local DEFER_MS = 300
local WATCH_DEBOUNCE_MS = 80
local HASH_CHUNK_BYTES = 1024 * 1024 -- 1 MiB chunked SHA-256 for files of any size
local READ_CHUNK_BYTES = 65536
local MAX_INSERT_BYTES = 10 * 1024 * 1024
local MAX_TRANSFER_BYTES = 1024 * 1024

local editor -- tenant_editor
local scratch_raw_dir -- configured parent folder from TENANT_EDITOR_SCRATCH
local scratch_base -- validated basename (scratch-<space>.md)
local scratch_path -- canonical path once validated/opened; nil when inactive
local scratch_buf -- buffer number of the scratch page
local saved_at -- epoch ms of the last save in this session, or nil
local hide_count = 0
local conflict = false
local disk_snap -- { sec, nsec, size, ino, dev, sha } of the last known baseline (tied to written bytes)
local reload_seq = 0
local last_view -- saved window view of scratch_buf
local saving = false
local save_cmd_ran = false
local save_cmd_ok = false
local save_cmd_err = nil
local save_cmd_conflict = false
local last_write_err = ""
local temp_seq = 0
local undo_refresh_tick = nil
local undo_refresh_seq = nil
local saved_quit_opts -- { hidden, confirm } while temporarily cleared for E37 refusal
local fcs_group -- dedicated augroup for buffer-local FileChangedShell
local write_group -- dedicated augroup for buffer-local BufWriteCmd
local rebinding = false
local in_buf_leave = false
local in_quit_pre = false
local in_vim_leave = false

local save_timer, watch_timer, watch_handle
local pending_cmd -- { cmd, bang } from CmdlineLeave
local zq_pending = false
local eol_states = {} -- undo seq -> { eol = bool, fixeol = bool }
local eol_state_order = {}
local MAX_EOL_STATES = 64
local auto_nofixeol = false

local ensure_buf, check_external_change, attach_write_cmd

local function current_instance()
  local ok, rpc = pcall(require, "tenant_editor.rpc")
  if ok and type(rpc) == "table" and type(rpc.instance) == "function" then
    return rpc.instance()
  end
  return nil
end

local function clear_eol_states()
  eol_states = {}
  eol_state_order = {}
  auto_nofixeol = false
end

local function remember_eol_state(seq, eol, fixeol)
  if type(seq) ~= "number" then return end
  if eol_states[seq] == nil then
    eol_state_order[#eol_state_order + 1] = seq
    while #eol_state_order > MAX_EOL_STATES do
      local oldest = table.remove(eol_state_order, 1)
      eol_states[oldest] = nil
    end
  end
  eol_states[seq] = { eol = eol == true, fixeol = fixeol == true }
end

local function restore_eol_for_seq(buf)
  if not buf or not api.nvim_buf_is_valid(buf) then return end
  local ok_ut, ut = pcall(fn.undotree, buf)
  if not ok_ut or type(ut) ~= "table" or type(ut.seq_cur) ~= "number" then return end
  local rec = eol_states[ut.seq_cur]
  if not rec then return end
  if vim.bo[buf].endofline ~= rec.eol then
    vim.bo[buf].endofline = rec.eol
  end
  if vim.bo[buf].fixendofline ~= rec.fixeol then
    vim.bo[buf].fixendofline = rec.fixeol
  end
end

local function sync_loaded_eol(buf)
  if not buf or not api.nvim_buf_is_valid(buf) or not api.nvim_buf_is_loaded(buf) then return end
  if not vim.bo[buf].endofline then
    vim.bo[buf].fixendofline = false
    auto_nofixeol = true
  elseif auto_nofixeol then
    vim.bo[buf].fixendofline = true
    auto_nofixeol = false
  end
end

local function now_ms()
  local sec, usec = uv.gettimeofday()
  return sec * 1000 + math.floor(usec / 1000)
end

local function touch()
  state.touch("scratch")
end

local function warn_line(text)
  local space = math.max(vim.v.echospace - 1, 1)
  if space < 8 then return end
  local clipped = fn.strcharpart(text, 0, space)
  -- nvim_echo within echospace never triggers a hit-enter prompt even in a narrow column.
  pcall(api.nvim_echo, { { clipped, "WarningMsg" } }, true, {})
end

local function is_valid_scratch_name(name)
  if type(name) ~= "string" or #name == 0 or #name > 200 then return false end
  if name:lower() == "snippets.json" then return false end
  local slug = name:match("^scratch%-([a-z0-9._][a-z0-9._-]*[a-z0-9._])%.md$")
    or name:match("^scratch%-([a-z0-9._])%.md$")
  if not slug then return false end
  if slug:match("^%.+$") then return false end
  return true
end

local function is_inside_dir(target, dir)
  if type(target) ~= "string" or type(dir) ~= "string" or dir == "" then return false end
  local clean_dir = dir:gsub("/+$", "")
  if clean_dir == "" then return target:sub(1, 1) == "/" and #target > 1 end
  return target:sub(1, #clean_dir + 1) == (clean_dir .. "/")
end

local function validate_scratch_target(create_dir)
  if not scratch_raw_dir or not scratch_base then return false, nil, "scratch inactive" end
  if create_dir and not uv.fs_lstat(scratch_raw_dir) then
    fn.mkdir(scratch_raw_dir, "p")
  end
  local root = uv.fs_realpath(scratch_raw_dir)
  if not root then return false, nil, "scratch folder missing" end
  local root_stat = uv.fs_stat(root)
  if not root_stat or root_stat.type ~= "directory" then
    return false, nil, "scratch folder is not a directory"
  end

  local candidate = vim.fs.joinpath(root, scratch_base)
  local lstat = uv.fs_lstat(candidate)
  if not lstat then
    return true, candidate, nil
  end
  if lstat.type == "link" then
    return false, nil, scratch_base .. " is a symlink"
  end
  if lstat.type ~= "file" then
    return false, nil, scratch_base .. " is not a regular file"
  end
  if (lstat.nlink or 1) > 1 then
    return false, nil, scratch_base .. " has multiple hard links"
  end
  local real = uv.fs_realpath(candidate)
  if not real or real ~= candidate or not is_inside_dir(real, root) then
    return false, nil, scratch_base .. " resolves outside the scratch folder"
  end
  return true, candidate, nil
end

local function buf_matches_scratch(buf)
  if not scratch_path or type(buf) ~= "number" or not api.nvim_buf_is_valid(buf) then
    return false
  end
  if vim.bo[buf].buftype ~= "" then return false end
  local name = api.nvim_buf_get_name(buf)
  if name == "" then return false end
  local abs = fn.fnamemodify(name, ":p")
  if abs == scratch_path then return true end
  local dir = vim.fs.dirname(abs)
  local base = vim.fs.basename(abs)
  local real_dir = dir and dir ~= "" and uv.fs_realpath(dir) or nil
  if real_dir and base and base ~= "" then
    return vim.fs.joinpath(real_dir, base) == scratch_path
  end
  return false
end

local function path_matches_scratch(path)
  if not scratch_path or type(path) ~= "string" or path == "" then return false end
  local abs = fn.fnamemodify(path, ":p")
  if abs == scratch_path then return true end
  local dir = vim.fs.dirname(abs)
  local base = vim.fs.basename(abs)
  local real_dir = dir and dir ~= "" and uv.fs_realpath(dir) or nil
  if real_dir and base and base ~= "" then
    if vim.fs.joinpath(real_dir, base) == scratch_path then return true end
  end
  local real = uv.fs_realpath(abs)
  if real and real == scratch_path then return true end
  return false
end

-- Chunked SHA-256 digest over an open file descriptor for files of any size.
local function digest_fd(fd)
  local parts = {}
  local buf_chunks = {}
  local buf_len = 0
  local total = 0
  local offset = 0

  while true do
    local want = math.min(READ_CHUNK_BYTES, HASH_CHUNK_BYTES - buf_len)
    local chunk, err = uv.fs_read(fd, want, offset)
    if chunk == nil then
      return nil, nil, err
    end
    if chunk == "" then
      break
    end
    buf_chunks[#buf_chunks + 1] = chunk
    buf_len = buf_len + #chunk
    total = total + #chunk
    offset = offset + #chunk
    if buf_len == HASH_CHUNK_BYTES then
      parts[#parts + 1] = fn.sha256(table.concat(buf_chunks))
      buf_chunks = {}
      buf_len = 0
    end
  end

  if total <= HASH_CHUNK_BYTES then
    if #parts == 1 then
      return parts[1], total, nil
    end
    return fn.sha256(table.concat(buf_chunks)), total, nil
  end

  if buf_len > 0 then
    parts[#parts + 1] = fn.sha256(table.concat(buf_chunks))
  end
  return "c:" .. tostring(total) .. ":" .. fn.sha256(table.concat(parts, ":")), total, nil
end

local function read_file_snapshot(filepath, expected_ino, expected_dev)
  if not filepath then return nil, "missing path" end
  local lstat = uv.fs_lstat(filepath)
  if not lstat or lstat.type ~= "file" or (lstat.nlink or 1) ~= 1
    or (expected_ino and lstat.ino ~= expected_ino)
    or (expected_dev and lstat.dev ~= expected_dev) then
    return nil, "file changed during read"
  end
  local fd, oerr = uv.fs_open(filepath, bit.bor(uv.constants.O_RDONLY, uv.constants.O_NONBLOCK), 0)
  if not fd then return nil, tostring(oerr or "cannot open file") end
  local fstat = uv.fs_fstat(fd)
  if not fstat or fstat.type ~= "file" or (fstat.nlink or 1) ~= 1
    or fstat.ino ~= lstat.ino or fstat.dev ~= lstat.dev then
    uv.fs_close(fd)
    return nil, "file changed during read"
  end
  local sha, total, derr = digest_fd(fd)
  uv.fs_close(fd)
  if not sha then return nil, tostring(derr or "cannot digest file") end
  return { sec = fstat.mtime.sec, nsec = fstat.mtime.nsec, size = total, ino = fstat.ino, dev = fstat.dev, sha = sha }, nil
end

local function read_disk_snapshot(filepath)
  return (read_file_snapshot(filepath))
end

local function clean_vim_error(err)
  local first = (tostring(err or ""):match("^([^\r\n]+)") or tostring(err or ""))
  local vim_part = first:match("Vim%(%a+%):(.+)$") or first:match("Vim:(.+)$")
  if vim_part then return vim.trim(vim_part) end
  local msg = editor and editor.reason and editor.reason(first) or first
  return vim.trim(msg:gsub("^.-:%d+: ", ""))
end

local function parse_cmdarg(cmdarg)
  local opts = {}
  if type(cmdarg) ~= "string" or cmdarg == "" then return opts end
  for token in cmdarg:gmatch("%S+") do
    local ff = token:match("^%+%+ff=(.+)$") or token:match("^%+%+fileformat=(.+)$")
    local enc = token:match("^%+%+enc=(.+)$") or token:match("^%+%+fileencoding=(.+)$")
    if ff then opts.ff = ff elseif enc then opts.fenc = enc end
  end
  return opts
end

local function create_temp_file(dir)
  local pid = fn.getpid()
  local flags = bit.bor(uv.constants.O_WRONLY, uv.constants.O_CREAT, uv.constants.O_EXCL)
  local last_err
  for _ = 1, 16 do
    temp_seq = temp_seq + 1
    local suffix = string.format("%d.%d.%06x", pid, temp_seq, math.random(0, 0xffffff))
    local tmp_path = vim.fs.joinpath(dir, "." .. scratch_base .. ".tmp." .. suffix)
    local fd, err = uv.fs_open(tmp_path, flags, 384) -- 0600 private temp file
    if fd then
      local fstat, serr = uv.fs_fstat(fd)
      uv.fs_close(fd)
      if not fstat or fstat.type ~= "file" or (fstat.nlink or 1) ~= 1 then
        pcall(uv.fs_unlink, tmp_path)
        return nil, nil, nil, tostring(serr or "temporary file changed during create")
      end
      return tmp_path, fstat.ino, fstat.dev, nil
    end
    last_err = err
    if not tostring(err or ""):find("EEXIST", 1, true) then break end
  end
  return nil, nil, nil, tostring(last_err or "cannot create temporary file")
end

local function verify_lossless_encoding(buf, tmp_path, write_output, cmdarg)
  local opts = parse_cmdarg(cmdarg)
  local eff_fenc = (opts.fenc ~= nil and opts.fenc or vim.bo[buf].fileencoding or ""):lower()
  if eff_fenc == "" or eff_fenc == "utf-8" or eff_fenc == "utf8" then
    return true, nil
  end
  local hint = "Encoding " .. eff_fenc .. " loses text (:setl fenc=utf-8 to save UTF-8)"
  if type(write_output) == "string" and write_output:find("CONVERSION ERROR", 1, true) then
    return false, hint
  end
  local orig = api.nvim_buf_get_lines(buf, 0, -1, false)
  if #orig == 1 and orig[1] == "" then
    return true, nil
  end
  local eff_ff = (opts.ff or vim.bo[buf].fileformat or "unix"):lower()
  if not eff_fenc:match("^[a-z0-9._-]+$")
    or (eff_ff ~= "unix" and eff_ff ~= "dos" and eff_ff ~= "mac") then
    return false, hint
  end

  local prev_ei, prev_cpo = vim.o.eventignore, vim.o.cpoptions
  vim.o.eventignore = "all"
  if prev_cpo:find("a", 1, true) then
    vim.o.cpoptions = prev_cpo:gsub("a", "")
  end
  local check_buf
  local ok_rt, matched = pcall(function()
    check_buf = api.nvim_create_buf(false, true)
    api.nvim_buf_call(check_buf, function()
      vim.cmd(
        "noautocmd keepalt keepjumps silent 0read ++enc="
          .. eff_fenc
          .. " ++ff="
          .. eff_ff
          .. " "
          .. fn.fnameescape(tmp_path)
      )
    end)
    local got = api.nvim_buf_get_lines(check_buf, 0, -2, false)
    if #got ~= #orig then return false end
    for i = 1, #orig do
      if got[i] ~= orig[i] then return false end
    end
    return true
  end)
  if check_buf and api.nvim_buf_is_valid(check_buf) then
    pcall(vim.cmd, "noautocmd bwipeout! " .. check_buf)
  end
  if vim.o.cpoptions ~= prev_cpo then
    vim.o.cpoptions = prev_cpo
  end
  vim.o.eventignore = prev_ei

  if not ok_rt or not matched then
    return false, hint
  end
  return true, nil
end

local function snapshots_differ(a, b)
  if a == nil and b == nil then return false end
  if a == nil or b == nil then return true end
  if a.sha and b.sha then return a.sha ~= b.sha end
  return a.sec ~= b.sec or a.nsec ~= b.nsec or a.size ~= b.size or a.ino ~= b.ino or a.dev ~= b.dev
end

local function disk_changed()
  if not scratch_path then return false end
  return snapshots_differ(disk_snap, read_disk_snapshot(scratch_path))
end

local function stop_save_timer()
  if save_timer then pcall(save_timer.stop, save_timer) end
end

local function warn_conflict()
  warn_line("Disk conflict: :e! or :w!")
end

local function mark_conflict(force_warn, quiet)
  stop_save_timer()
  local first = not conflict
  conflict = true
  if first then
    touch()
    if not quiet then warn_conflict() end
  elseif force_warn and not quiet then
    warn_conflict()
  end
end

local function clear_fcs()
  if fcs_group then
    pcall(api.nvim_clear_autocmds, { group = fcs_group })
  end
end

local function clear_write_cmd()
  if write_group then
    pcall(api.nvim_clear_autocmds, { group = write_group })
  end
end

local function attach_fcs(buf)
  if not fcs_group or not api.nvim_buf_is_valid(buf) then return end
  clear_fcs()
  api.nvim_create_autocmd("FileChangedShell", {
    group = fcs_group,
    buffer = buf,
    callback = function(ev)
      if ev.buf ~= scratch_buf or not buf_matches_scratch(ev.buf) then return end
      local valid, resolved, reason = validate_scratch_target(false)
      if not valid or resolved ~= scratch_path then
        vim.v.fcs_choice = ""
        stop_save_timer()
        if reason then warn_line("Scratch refused: " .. reason) end
        return
      end
      local reason_fcs = vim.v.fcs_reason
      if reason_fcs == "deleted" then
        vim.v.fcs_choice = ""
        if vim.bo[ev.buf].modified then mark_conflict() end
        return
      end
      if vim.bo[ev.buf].modified then
        vim.v.fcs_choice = ""
        mark_conflict()
      else
        vim.v.fcs_choice = "reload"
      end
    end,
  })
end

local function ensure_file_exists(filepath)
  local dir = vim.fs.dirname(filepath)
  if dir and dir ~= "" then fn.mkdir(dir, "p") end
  local flags = bit.bor(uv.constants.O_WRONLY, uv.constants.O_CREAT, uv.constants.O_EXCL)
  local fd = uv.fs_open(filepath, flags, 438) -- 0666 masked by umask; fails harmlessly if file exists
  if fd then uv.fs_close(fd) end
end

local function is_empty_unnamed(buf)
  return api.nvim_buf_is_valid(buf)
    and api.nvim_buf_get_name(buf) == ""
    and vim.bo[buf].buftype == ""
    and not vim.bo[buf].modified
    and api.nvim_buf_line_count(buf) == 1
    and api.nvim_buf_get_lines(buf, 0, 1, false)[1] == ""
end

local function configure_buf(buf)
  if not api.nvim_buf_is_valid(buf) then return end
  vim.bo[buf].buflisted = true
  vim.bo[buf].autoread = true
  -- Keep LazyVim/conform from reformatting prose on 1-second autosaves.
  vim.b[buf].autoformat = false
  attach_fcs(buf)
  attach_write_cmd(buf)
end

local function detach_buf(buf)
  stop_save_timer()
  undo_refresh_tick = nil
  undo_refresh_seq = nil
  clear_eol_states()
  clear_fcs()
  clear_write_cmd()
  if buf and api.nvim_buf_is_valid(buf) then
    pcall(function() vim.b[buf].autoformat = nil end)
  end
  if scratch_buf == buf then
    scratch_buf = nil
  end
  conflict = false
end

ensure_buf = function()
  if not scratch_path then return nil end

  -- Keep an already-open scratch buffer alive even if the disk target later became invalid.
  if scratch_buf then
    if api.nvim_buf_is_valid(scratch_buf) and buf_matches_scratch(scratch_buf) then
      configure_buf(scratch_buf)
      if api.nvim_buf_is_loaded(scratch_buf) then
        return scratch_buf
      end
      local valid, resolved, reason = validate_scratch_target(false)
      if not valid then
        stop_save_timer()
        if reason then warn_line("Scratch refused: " .. reason) end
        return nil
      end
      scratch_path = resolved
      editor.without_swap_question(function() fn.bufload(scratch_buf) end)
      sync_loaded_eol(scratch_buf)
      disk_snap = read_disk_snapshot(scratch_path)
      return scratch_buf
    end
    detach_buf(scratch_buf)
  end

  local valid, resolved, reason = validate_scratch_target(true)
  if not valid then
    stop_save_timer()
    if reason then warn_line("Scratch refused: " .. reason) end
    return nil
  end
  scratch_path = resolved

  ensure_file_exists(scratch_path)
  local valid_after, resolved_after, reason_after = validate_scratch_target(false)
  if not valid_after then
    if reason_after then warn_line("Scratch refused: " .. reason_after) end
    return nil
  end
  scratch_path = resolved_after

  editor.without_swap_question(function()
    scratch_buf = fn.bufadd(scratch_path)
    configure_buf(scratch_buf)
    fn.bufload(scratch_buf)
  end)
  sync_loaded_eol(scratch_buf)
  disk_snap = read_disk_snapshot(scratch_path)
  conflict = false
  touch()
  state.touch("buffers")
  return scratch_buf
end

local function verify_scratch_buf()
  if not scratch_path or not scratch_buf then return false end
  if not api.nvim_buf_is_valid(scratch_buf) or not buf_matches_scratch(scratch_buf) then
    detach_buf(scratch_buf)
    ensure_buf()
    return false
  end
  return true
end

--- Buffer id of the scratch page, or nil when inactive.
function M.id()
  if scratch_buf and buf_matches_scratch(scratch_buf) then return scratch_buf end
  return nil
end

--- Canonical path of the scratch page, or nil when inactive.
function M.path()
  return scratch_path
end

--- True when `buf` is the space's scratch buffer.
function M.is_scratch(buf)
  return buf_matches_scratch(buf)
end

--- Current scratch state published to the app via state.lua.
function M.state()
  if not scratch_path then return vim.NIL end
  return {
    id = M.id() or vim.NIL,
    saved_at = saved_at or vim.NIL,
    hide = hide_count,
    conflict = conflict,
  }
end

-- Autosave, owned write path, and external change handling ------------------------------------------

local function schedule_save(delay_ms)
  if not scratch_path or conflict or not save_timer then return end
  stop_save_timer()
  save_timer:start(delay_ms or AUTOSAVE_MS, 0, vim.schedule_wrap(function()
    if not verify_scratch_buf() then return end
    if not vim.bo[scratch_buf].modified or conflict then return end
    local mode = api.nvim_get_mode()
    if mode.blocking or mode.mode:sub(1, 1) == "c" then
      schedule_save(DEFER_MS)
      return
    end
    M.save()
  end))
end

local function reconcile_after_write(buf, written_snap, edited_in_post)
  local buf_dirty = edited_in_post == true or vim.bo[buf].modified
  local actual = read_disk_snapshot(scratch_path)

  -- Never report success unless both written content and on-disk content are verified by digest.
  if not (written_snap and written_snap.sha and actual and actual.sha) then
    if written_snap and written_snap.sha then
      disk_snap = written_snap
    end
    if not vim.bo[buf].modified then
      vim.bo[buf].modified = true
    end
    mark_conflict(false, saving)
    return false, true
  end

  if actual.sha == written_snap.sha then
    disk_snap = actual
    conflict = false
    saved_at = now_ms()
    if buf_dirty and not vim.bo[buf].modified then
      vim.bo[buf].modified = true
    end
    touch()
    state.touch("buffers")
    if buf_dirty then
      schedule_save(AUTOSAVE_MS)
      return false, false
    end
    return true, false
  end

  -- A second writer changed (or replaced) the file after our write.
  -- Keep the baseline tied to the bytes we wrote so the external change is never masked.
  disk_snap = written_snap
  if buf_dirty then
    if not vim.bo[buf].modified then
      vim.bo[buf].modified = true
    end
    mark_conflict(false, saving)
    return false, true
  end
  stop_save_timer()
  vim.schedule(check_external_change)
  return false, false
end

local function write_undo_file(buf, quiet)
  if not scratch_path or not api.nvim_buf_is_valid(buf) or not buf_matches_scratch(buf) then
    return false
  end
  if not vim.bo[buf].undofile then
    return true
  end
  local ok_path, uf = pcall(fn.undofile, scratch_path)
  if not ok_path then
    if not quiet then
      warn_line("Scratch undo save failed: " .. clean_vim_error(uf))
    end
    return false
  end
  if type(uf) ~= "string" or uf == "" then
    return true
  end
  local prev_verbose = vim.o.verbose
  if prev_verbose ~= 0 then
    vim.o.verbose = 0
  end
  local ok_u, res_u = pcall(api.nvim_buf_call, buf, function()
    return api.nvim_exec2("silent wundo " .. fn.fnameescape(uf), { output = true })
  end)
  if vim.o.verbose ~= prev_verbose then
    vim.o.verbose = prev_verbose
  end
  if not ok_u then
    if not quiet then
      warn_line("Scratch undo save failed: " .. clean_vim_error(res_u))
    end
    return false
  end
  local out = type(res_u) == "table" and vim.trim(res_u.output or "") or ""
  if out ~= "" then
    if not quiet then
      warn_line("Scratch undo save failed: " .. out)
    end
    return false
  end
  return true
end

local function refresh_undo_file(buf)
  local expected_tick = undo_refresh_tick
  local expected_seq = undo_refresh_seq
  undo_refresh_tick = nil
  undo_refresh_seq = nil
  if not expected_tick or not buf or buf ~= scratch_buf then return end
  if not api.nvim_buf_is_valid(buf) or not buf_matches_scratch(buf) then return end
  if vim.bo[buf].modified or not vim.bo[buf].undofile then return end
  if not in_vim_leave and api.nvim_buf_get_changedtick(buf) ~= expected_tick then return end
  if expected_seq ~= nil then
    local ok_ut, ut = pcall(fn.undotree, buf)
    if not ok_ut or type(ut) ~= "table" or ut.seq_cur ~= expected_seq then return end
  end
  if disk_changed() then return end
  write_undo_file(buf, true)
end

local function write_scratch_buf(buf, bang, cmdarg)
  stop_save_timer()
  if not api.nvim_buf_is_valid(buf) or not api.nvim_buf_is_loaded(buf) then
    return false, "Scratch write refused: buffer not loaded", false
  end
  local valid, resolved, reason = validate_scratch_target(false)
  if not valid or resolved ~= scratch_path then
    return false, "Scratch write refused: " .. (reason or "path changed"), false
  end

  local before_lstat = uv.fs_lstat(scratch_path)
  if before_lstat and (before_lstat.type ~= "file" or (before_lstat.nlink or 1) > 1) then
    return false, "Scratch write refused: " .. scratch_base .. " changed", false
  end

  if not bang and vim.bo[buf].readonly then
    return false, "E45: 'readonly' option is set (add ! to override)", false
  end
  if not bang and before_lstat and not uv.fs_access(scratch_path, "W") then
    return false, "E505: " .. scratch_base .. " is read-only (add ! to override)", false
  end

  if not bang and (conflict or disk_changed()) then
    return false, "Disk conflict: :e! or :w!", true
  end

  local dir = vim.fs.dirname(scratch_path)
  local tmp_path, tmp_ino, tmp_dev, cerr = create_temp_file(dir)
  if not tmp_path then
    if not vim.bo[buf].modified then vim.bo[buf].modified = true end
    return false, "Scratch write failed: " .. tostring(cerr or "cannot create temp file"), false
  end

  local function fail_write(msg, is_conflict)
    pcall(uv.fs_unlink, tmp_path)
    if api.nvim_buf_is_valid(buf) and not vim.bo[buf].modified then
      vim.bo[buf].modified = true
    end
    return false, msg, is_conflict == true
  end

  local write_cmd = "noautocmd keepalt keepjumps write!"
    .. (cmdarg and cmdarg ~= "" and (" " .. cmdarg) or "")
    .. " " .. fn.fnameescape(tmp_path)
  local prev_backup, prev_writebackup, prev_cpo = vim.o.backup, vim.o.writebackup, vim.o.cpoptions
  vim.o.backup = false
  vim.o.writebackup = false
  if prev_cpo:find("A", 1, true) then
    vim.o.cpoptions = prev_cpo:gsub("A", "")
  end
  local ok_w, res_w = pcall(api.nvim_buf_call, buf, function()
    return api.nvim_exec2(write_cmd, { output = true })
  end)
  vim.o.backup = prev_backup
  vim.o.writebackup = prev_writebackup
  if vim.o.cpoptions ~= prev_cpo then
    vim.o.cpoptions = prev_cpo
  end
  if not ok_w then
    local wmsg = clean_vim_error(res_w)
    if wmsg:find("E513", 1, true) then
      return fail_write("E513: conversion failed (:setl fenc=utf-8 to save UTF-8)", false)
    end
    return fail_write("Scratch write failed: " .. wmsg, false)
  end

  local ok_enc, enc_err = verify_lossless_encoding(buf, tmp_path, type(res_w) == "table" and res_w.output or "", cmdarg)
  if not ok_enc then
    return fail_write(enc_err, false)
  end

  local written_snap, snap_err = read_file_snapshot(tmp_path, tmp_ino, tmp_dev)
  if not written_snap or not written_snap.sha then
    return fail_write("Scratch write failed: " .. tostring(snap_err or "digest failed"), false)
  end

  if before_lstat and before_lstat.mode then
    local ok_ch, ch_err = uv.fs_chmod(tmp_path, bit.band(before_lstat.mode, 511))
    if not ok_ch then
      return fail_write("Scratch write failed: " .. tostring(ch_err or "chmod failed"), false)
    end
  end

  local valid2, resolved2, reason2 = validate_scratch_target(false)
  if not valid2 or resolved2 ~= scratch_path then
    return fail_write("Scratch write refused: " .. (reason2 or "path changed"), false)
  end
  if not bang then
    if disk_snap == nil then
      if uv.fs_lstat(scratch_path) ~= nil then
        return fail_write("Disk conflict: :e! or :w!", true)
      end
    else
      local now_snap = read_disk_snapshot(scratch_path)
      if not now_snap
        or (disk_snap.ino and now_snap.ino ~= disk_snap.ino)
        or (disk_snap.dev and now_snap.dev ~= disk_snap.dev)
        or snapshots_differ(disk_snap, now_snap) then
        return fail_write("Disk conflict: :e! or :w!", true)
      end
    end
  end

  local prev_saving = saving
  saving = true
  local ok_ren, ren_err = uv.fs_rename(tmp_path, scratch_path)
  if not ok_ren then
    saving = prev_saving
    return fail_write("Scratch write failed: " .. tostring(ren_err or "rename failed"), false)
  end
  undo_refresh_tick = nil
  undo_refresh_seq = nil

  -- Clear modified before BufWritePost so Neovim updates b_mtime and undo saved-state on return.
  vim.bo[buf].modified = false
  local tick_after_write = api.nvim_buf_get_changedtick(buf)
  pcall(api.nvim_exec_autocmds, "BufWritePost", { buffer = buf, modeline = false })
  saving = prev_saving

  if not api.nvim_buf_is_valid(buf) or not buf_matches_scratch(buf) then
    return true, nil, false
  end

  local edited_in_post = api.nvim_buf_get_changedtick(buf) ~= tick_after_write
  local rec_ok, rec_conflict = reconcile_after_write(buf, written_snap, edited_in_post)
  if rec_conflict then
    return false, "Disk conflict: :e! or :w!", true
  end
  if rec_ok and not prev_saving and not vim.bo[buf].modified then
    if write_undo_file(buf, false) and vim.bo[buf].undofile then
      undo_refresh_tick = api.nvim_buf_get_changedtick(buf)
      local ok_ut, ut = pcall(fn.undotree, buf)
      undo_refresh_seq = ok_ut and type(ut) == "table" and ut.seq_cur or nil
      vim.schedule(function() refresh_undo_file(buf) end)
    end
  end
  return rec_ok, nil, false
end

local function forward_native_write(buf, target_file, detach_permanently)
  local bang = vim.v.cmdbang == 1
  local cmdarg = vim.v.cmdarg or ""
  if detach_permanently then
    if buf == scratch_buf then
      detach_buf(buf)
      ensure_buf()
    else
      clear_write_cmd()
    end
  else
    clear_write_cmd()
  end

  local cmd = "write"
    .. (bang and "!" or "")
    .. (cmdarg ~= "" and (" " .. cmdarg) or "")
    .. (target_file and target_file ~= "" and (" " .. fn.fnameescape(target_file)) or "")
  local ok, err = pcall(api.nvim_buf_call, buf, function()
    vim.cmd(cmd)
  end)

  if not detach_permanently and buf == scratch_buf and api.nvim_buf_is_valid(buf) and buf_matches_scratch(buf) then
    attach_write_cmd(buf)
  end
  if not ok then
    return false, clean_vim_error(err)
  end
  return true, nil
end

function M._last_write_err()
  local msg = last_write_err
  last_write_err = ""
  return msg
end

function M._guard_write(file)
  last_write_err = ""
  if not scratch_path or not path_matches_scratch(file) then return "" end
  local valid, resolved, reason = validate_scratch_target(false)
  if not valid or resolved ~= scratch_path then
    stop_save_timer()
    last_write_err = "Scratch write refused: " .. (reason or "path changed")
    return last_write_err
  end
  return ""
end

function M._write_cmd(buf, file)
  last_write_err = ""
  local target = (type(file) == "string" and file ~= "") and file or api.nvim_buf_get_name(buf)
  if buf ~= scratch_buf or not path_matches_scratch(target) then
    local detach_permanently = buf ~= scratch_buf or not buf_matches_scratch(buf)
    local ok_fwd, fwd_err = forward_native_write(buf, target, detach_permanently)
    if not ok_fwd then
      last_write_err = fwd_err or "Write failed"
      return last_write_err
    end
    return ""
  end
  if not buf_matches_scratch(buf) then
    -- Buffer was renamed without BufFilePost (e.g. nvim_buf_set_name) yet wrote to scratch_path.
    local valid, resolved, reason = validate_scratch_target(false)
    if not valid or resolved ~= scratch_path then
      detach_buf(buf)
      ensure_buf()
      local msg = "Scratch write refused: " .. (reason or "path changed")
      if saving then
        save_cmd_ran = true
        save_cmd_ok = false
        save_cmd_err = msg
        save_cmd_conflict = false
        return ""
      end
      last_write_err = msg
      return msg
    end
    local ok_fwd, fwd_err = forward_native_write(buf, target, true)
    if not ok_fwd then
      last_write_err = fwd_err or "Write failed"
      return last_write_err
    end
    return ""
  end

  local ok, err_msg, is_conflict = write_scratch_buf(buf, vim.v.cmdbang == 1, vim.v.cmdarg)
  if saving then
    save_cmd_ran = true
    save_cmd_ok = ok
    save_cmd_err = err_msg
    save_cmd_conflict = is_conflict == true
    return ""
  end
  if not ok then
    if is_conflict then
      mark_conflict(false, true)
    end
    if err_msg and err_msg ~= "" then
      last_write_err = err_msg
      return err_msg
    end
    return ""
  end
  vim.schedule(check_external_change)
  return ""
end

attach_write_cmd = function(buf)
  if not write_group or not api.nvim_buf_is_valid(buf) then return end
  clear_write_cmd()
  api.nvim_create_autocmd("BufWriteCmd", {
    group = write_group,
    buffer = buf,
    nested = true,
    command = "if !empty(v:lua.require('tenant_editor.scratch')._write_cmd(str2nr(expand('<abuf>')), expand('<afile>'))) | throw v:lua.require('tenant_editor.scratch')._last_write_err() | endif",
  })
end

--- Saves the scratch buffer if modified and not in conflict. Returns true when clean/saved.
function M.save()
  stop_save_timer()
  if not scratch_path or not scratch_buf then return true end
  if not verify_scratch_buf() then return true end
  if not api.nvim_buf_is_loaded(scratch_buf) then return true end
  if not vim.bo[scratch_buf].modified then return true end
  if conflict then return false end

  local valid, resolved, reason = validate_scratch_target(false)
  if not valid or resolved ~= scratch_path then
    warn_line("Scratch save refused: " .. (reason or "path changed"))
    return false
  end

  if disk_changed() then
    mark_conflict()
    return false
  end

  saving = true
  save_cmd_ran = false
  save_cmd_ok = false
  save_cmd_err = nil
  save_cmd_conflict = false
  local ok, err = pcall(api.nvim_buf_call, scratch_buf, function()
    vim.cmd("silent keepjumps update")
  end)
  local ran = save_cmd_ran
  local cmd_ok = save_cmd_ok
  local cmd_err = save_cmd_err
  local cmd_conflict = save_cmd_conflict
  saving = false
  save_cmd_ran = false
  save_cmd_ok = false
  save_cmd_err = nil
  save_cmd_conflict = false

  if not ok then
    local msg = clean_vim_error(err)
    if msg:find("E211") or msg:find("W12") or msg:lower():find("changed") then
      mark_conflict()
    else
      warn_line("Scratch save failed: " .. msg)
    end
    return false
  end
  if ran then
    if not cmd_ok then
      if cmd_conflict then
        mark_conflict(true)
      elseif cmd_err and cmd_err ~= "" then
        warn_line(cmd_err)
      end
    elseif scratch_buf and api.nvim_buf_is_valid(scratch_buf) and buf_matches_scratch(scratch_buf)
      and not vim.bo[scratch_buf].modified then
      write_undo_file(scratch_buf, false)
    end
    return cmd_ok
  end
  if not scratch_buf or not api.nvim_buf_is_valid(scratch_buf) or not buf_matches_scratch(scratch_buf) then
    return true
  end
  if not vim.bo[scratch_buf].modified then
    -- Fallback only if an external non-nested autocmd skipped BufWriteCmd.
    local rec_ok, rec_conflict = reconcile_after_write(scratch_buf, nil, false)
    if rec_conflict then mark_conflict(true) end
    return rec_ok
  end
  return false
end

check_external_change = function()
  if saving or not scratch_path or not scratch_buf then return end
  if not verify_scratch_buf() then return end
  if not api.nvim_buf_is_loaded(scratch_buf) then return end
  local valid, resolved = validate_scratch_target(false)
  if not valid or resolved ~= scratch_path then
    stop_save_timer()
    return
  end
  if not disk_changed() then return end

  if vim.bo[scratch_buf].modified then
    mark_conflict()
    return
  end

  local mode = api.nvim_get_mode()
  if mode.blocking or mode.mode:sub(1, 1) == "c" then
    if watch_timer then
      watch_timer:stop()
      watch_timer:start(DEFER_MS, 0, vim.schedule_wrap(check_external_change))
    end
    return
  end

  local before = reload_seq
  pcall(vim.cmd, "silent! checktime " .. scratch_buf)
  -- Coarse filesystem timestamps can make checktime skip a same-second edit.
  local still_valid, still_resolved = validate_scratch_target(false)
  if reload_seq == before and still_valid and still_resolved == scratch_path
    and api.nvim_buf_is_valid(scratch_buf) and buf_matches_scratch(scratch_buf)
    and not vim.bo[scratch_buf].modified and disk_changed() and uv.fs_lstat(scratch_path) then
    if api.nvim_get_current_buf() ~= scratch_buf or mode.mode == "n" then
      editor.without_swap_question(function()
        api.nvim_buf_call(scratch_buf, function()
          local view = api.nvim_get_current_buf() == scratch_buf and fn.winsaveview() or nil
          pcall(vim.cmd, "silent! edit!")
          if view then pcall(fn.winrestview, view) end
        end)
      end)
      if api.nvim_buf_is_valid(scratch_buf) and buf_matches_scratch(scratch_buf) and not vim.bo[scratch_buf].modified then
        local valid_after, resolved_after = validate_scratch_target(false)
        if valid_after and resolved_after == scratch_path then
          disk_snap = read_disk_snapshot(scratch_path)
          if conflict then
            conflict = false
            touch()
          end
        end
      end
    end
  end
end

local function start_watch()
  if not scratch_path then return end
  if watch_handle then pcall(watch_handle.stop, watch_handle) end
  local dir = vim.fs.dirname(scratch_path)
  local base = vim.fs.basename(scratch_path)
  watch_handle = uv.new_fs_event()
  watch_timer = watch_timer or uv.new_timer()
  pcall(watch_handle.start, watch_handle, dir, {}, function(err, name)
    if err then return end
    if name == nil or name == base then
      watch_timer:stop()
      watch_timer:start(WATCH_DEBOUNCE_MS, 0, vim.schedule_wrap(check_external_change))
    end
  end)
end

-- Quit interception ---------------------------------------------------------------------------------

local function parse_last_cmd(line)
  local cur = vim.trim(line or "")
  local last
  for _ = 1, 16 do
    if cur == "" then break end
    local ok, parsed = pcall(api.nvim_parse_cmd, cur, {})
    if not ok or type(parsed) ~= "table" then break end
    last = parsed
    if not parsed.nextcmd or parsed.nextcmd == "" then break end
    cur = vim.trim(parsed.nextcmd)
  end
  return last
end

local function is_quit_all(cmd)
  return cmd == "qall" or cmd == "wqall" or cmd == "xall" or cmd == "cquit"
end

local function non_float_wins()
  local list = {}
  for _, w in ipairs(api.nvim_list_wins()) do
    if api.nvim_win_get_config(w).relative == "" then
      list[#list + 1] = w
    end
  end
  return list
end

local function on_quit_pre()
  if in_quit_pre then return end
  local cmd_info = pending_cmd
  pending_cmd = nil
  local is_zq = zq_pending
  zq_pending = false

  if cmd_info and is_quit_all(cmd_info.cmd) then
    return
  end

  local win = api.nvim_get_current_win()
  if api.nvim_win_get_config(win).relative ~= "" then return end

  -- With splits or multiple tabs, let Vim close only the current split.
  if #non_float_wins() > 1 then return end

  local buf = api.nvim_win_get_buf(win)
  local sbuf = ensure_buf()
  if not sbuf then return end

  in_quit_pre = true
  local ok_q, err_q = pcall(function()
    if buf == sbuf then
      local view = api.nvim_win_call(win, fn.winsaveview)
      last_view = view
      local can_hide = true
      local valid, resolved, reason = validate_scratch_target(false)
      if not valid or resolved ~= scratch_path then
        stop_save_timer()
        warn_line("Scratch save refused: " .. (reason or "path changed"))
        can_hide = false
      elseif conflict or (vim.bo[sbuf].modified and disk_changed()) then
        mark_conflict(true)
        can_hide = false
      elseif vim.bo[sbuf].modified then
        if not M.save() then can_hide = false end
      end

      local scratch_win = api.nvim_open_win(sbuf, false, { split = "below", win = win })
      pcall(api.nvim_win_call, scratch_win, function() fn.winrestview(view) end)
      vim.schedule(function()
        if not api.nvim_win_is_valid(win) and api.nvim_win_is_valid(scratch_win) then
          if can_hide then
            hide_count = hide_count + 1
            touch()
          end
        elseif api.nvim_win_is_valid(scratch_win) then
          -- Quit was aborted (for example a refused :qa); clean up the guard split.
          pcall(api.nvim_win_close, scratch_win, true)
        end
      end)
      return
    end

    local bang = is_zq or (cmd_info and cmd_info.bang == true)
    if vim.bo[buf].buftype == "" and vim.bo[buf].modified and not bang then
      -- Refuse with Vim's own E37 even when hidden=true or LazyVim's confirm=true.
      -- Save the original pair only once until the scheduled restore completes.
      if not saved_quit_opts then
        saved_quit_opts = { hidden = vim.o.hidden, confirm = vim.o.confirm }
        vim.schedule(function()
          local restore = saved_quit_opts
          saved_quit_opts = nil
          if restore then
            vim.o.hidden = restore.hidden
            vim.o.confirm = restore.confirm
          end
        end)
      end
      vim.o.hidden = false
      vim.o.confirm = false
      return
    end

    -- Keep Neovim alive with a split showing the scratch page; delete the closed file buffer after.
    local scratch_win = api.nvim_open_win(sbuf, false, { split = "below", win = win })
    if last_view then
      pcall(api.nvim_win_call, scratch_win, function() fn.winrestview(last_view) end)
    end
    local target = buf
    local is_file_buf = vim.bo[buf].buftype == ""
    vim.schedule(function()
      if not api.nvim_win_is_valid(win) and api.nvim_win_is_valid(scratch_win) then
        if is_file_buf and api.nvim_buf_is_valid(target) and target ~= sbuf and #fn.win_findbuf(target) == 0 then
          pcall(api.nvim_buf_delete, target, { force = bang })
        end
        state.touch("buffers", "cursor", "scratch")
      elseif api.nvim_win_is_valid(scratch_win) then
        pcall(api.nvim_win_close, scratch_win, true)
      end
    end)
  end)
  in_quit_pre = false
  if not ok_q then error(err_q, 0) end
end

-- Snippet insertion into the scratch page -----------------------------------------------------------

local function is_busy_mode()
  local m = api.nvim_get_mode()
  if not m then return false end
  if m.blocking then return true end
  local mode = m.mode or ""
  if mode:find("^[iRtcsS\19r!]") then return true end
  if mode:sub(1, 2) == "no" then return true end
  return false
end

local function runtime_dir()
  local srv = vim.v.servername
  if type(srv) ~= "string" or srv == "" then return nil end
  local dir = vim.fs.dirname(srv)
  if not dir or dir == "" then return nil end
  local real = uv.fs_realpath(dir)
  if not real then return nil end
  local st = uv.fs_stat(real)
  if not st or st.type ~= "directory" then return nil end
  return real
end

local function read_private_file(filepath)
  if type(filepath) ~= "string" or filepath == "" or filepath:sub(1, 1) ~= "/" or filepath:find("[%z\r\n]") then
    return nil, "bad transfer file"
  end
  local run_dir = runtime_dir()
  if not run_dir then return nil, "no runtime folder" end

  local parent = vim.fs.dirname(filepath)
  local base = vim.fs.basename(filepath)
  if not parent or parent == "" or not base or base == "" or base == "." or base == ".." then
    return nil, "bad transfer file"
  end

  local parent_lstat = uv.fs_lstat(parent)
  if not parent_lstat or parent_lstat.type == "link" or parent_lstat.type ~= "directory" then
    return nil, "transfer folder is not a non-symlink directory"
  end
  local real_parent = uv.fs_realpath(parent)
  if not real_parent then return nil, "missing transfer folder" end

  if real_parent == run_dir then
    if uv.getuid and parent_lstat.uid ~= nil and parent_lstat.uid ~= uv.getuid() then
      return nil, "runtime folder belongs to another user"
    end
  else
    local grand = vim.fs.dirname(parent)
    local sub_name = vim.fs.basename(parent)
    local real_grand = grand and uv.fs_realpath(grand) or nil
    if not real_grand or real_grand ~= run_dir or not sub_name or sub_name == "" or sub_name == "." or sub_name == ".." then
      return nil, "transfer file outside runtime folder"
    end
    if real_parent ~= vim.fs.joinpath(run_dir, sub_name) then
      return nil, "transfer folder is a symlink"
    end
    if bit.band(parent_lstat.mode or 0, 511) ~= 448 then
      return nil, "transfer folder must be mode 0700"
    end
    if uv.getuid and parent_lstat.uid ~= nil and parent_lstat.uid ~= uv.getuid() then
      return nil, "transfer folder belongs to another user"
    end
  end

  local lstat = uv.fs_lstat(filepath)
  if not lstat then return nil, "missing transfer file" end
  if lstat.type == "link" then return nil, "transfer file is a symlink" end
  if lstat.type ~= "file" then return nil, "transfer file is not a regular file" end
  if (lstat.nlink or 1) ~= 1 then return nil, "transfer file has multiple hard links" end
  if bit.band(lstat.mode or 0, 511) ~= 384 then return nil, "transfer file must be mode 0600" end
  if uv.getuid and lstat.uid ~= nil and lstat.uid ~= uv.getuid() then
    return nil, "transfer file belongs to another user"
  end
  if (lstat.size or 0) > MAX_TRANSFER_BYTES then
    return nil, "transfer file exceeds 1 MiB"
  end

  local real = uv.fs_realpath(filepath)
  if not real or real ~= vim.fs.joinpath(real_parent, base) or not is_inside_dir(real, run_dir) then
    return nil, "transfer file outside runtime folder"
  end

  local flags = bit.bor(uv.constants.O_RDONLY, uv.constants.O_NONBLOCK, uv.constants.O_NOFOLLOW or 0)
  local fd, oerr = uv.fs_open(real, flags, 0)
  if not fd then
    return nil, tostring(oerr or "cannot open transfer file")
  end

  local verified_dev, verified_ino = nil, nil
  local ok_read, text_or_err = pcall(function()
    local fstat = uv.fs_fstat(fd)
    if not fstat or fstat.type ~= "file" or (fstat.nlink or 1) ~= 1
      or bit.band(fstat.mode or 0, 511) ~= 384
      or (uv.getuid and fstat.uid ~= nil and fstat.uid ~= uv.getuid())
      or (fstat.size or 0) > MAX_TRANSFER_BYTES
      or fstat.ino ~= lstat.ino or fstat.dev ~= lstat.dev then
      error("transfer file changed during open", 0)
    end
    verified_dev = fstat.dev
    verified_ino = fstat.ino
    local chunks = {}
    local total = 0
    local offset = 0
    while true do
      local chunk, rerr = uv.fs_read(fd, READ_CHUNK_BYTES, offset)
      if chunk == nil then error(tostring(rerr or "read failed"), 0) end
      if chunk == "" then break end
      total = total + #chunk
      if total > MAX_TRANSFER_BYTES then error("transfer file exceeds 1 MiB", 0) end
      chunks[#chunks + 1] = chunk
      offset = offset + #chunk
    end
    return table.concat(chunks)
  end)

  pcall(uv.fs_close, fd)

  if not ok_read then
    return nil, tostring(text_or_err)
  end

  if verified_dev ~= nil and verified_ino ~= nil then
    local cur = uv.fs_lstat(real)
    if cur and cur.type == "file" and cur.dev == verified_dev and cur.ino == verified_ino then
      pcall(uv.fs_unlink, real)
    end
  end

  return text_or_err, nil
end

local function show_scratch_window(sbuf)
  local mode = api.nvim_get_mode().mode
  if mode:find("^[vV\22]") then
    pcall(vim.cmd, "normal! \27")
  end
  for _, w in ipairs(api.nvim_tabpage_list_wins(0)) do
    if api.nvim_win_get_config(w).relative == "" and api.nvim_win_get_buf(w) == sbuf then
      api.nvim_set_current_win(w)
      return w, nil
    end
  end
  local function takes(w)
    return w and api.nvim_win_is_valid(w) and api.nvim_win_get_config(w).relative == ""
      and not vim.wo[w].winfixbuf and vim.bo[api.nvim_win_get_buf(w)].buftype == ""
  end
  local win = state.file_win()
  if not takes(win) then win = vim.iter(api.nvim_tabpage_list_wins(0)):find(takes) end
  if win then
    api.nvim_set_current_win(win)
  else
    win = api.nvim_open_win(api.nvim_create_buf(false, true), true, { split = "above", win = -1 })
  end
  if api.nvim_get_current_buf() ~= sbuf then
    local ok_put, err_put = editor.without_swap_question(function()
      vim.cmd.buffer({ count = sbuf })
    end)
    if not ok_put then return nil, editor.reason(err_put) end
    if last_view and type(last_view) == "table" then
      pcall(fn.winrestview, last_view)
    end
  end
  return api.nvim_get_current_win(), nil
end

local function break_undo(buf)
  if vim.bo[buf].undolevels == -123456 then
    vim.o.undolevels = vim.o.undolevels
  else
    vim.bo[buf].undolevels = vim.bo[buf].undolevels
  end
end

--- Inserts text below the cursor line of the scratch page as one single undo step.
--- Accepts `{ text = "..." }` or `{ file = "<path>" }` (private 0600 file in runtime dir).
function M.insert(args)
  if is_busy_mode() then return nil, "busy" end
  if not scratch_path then return nil, "no scratch page" end
  if type(args) ~= "table" then return nil, "bad insert request" end

  local text
  if args.file ~= nil then
    local err
    text, err = read_private_file(args.file)
    if not text then return nil, err end
  elseif type(args.text) == "string" then
    if #args.text > MAX_INSERT_BYTES then return nil, "insert text too large" end
    text = args.text
  else
    return nil, "missing insert text"
  end

  if text:find("%z") then return nil, "insert text contains NUL byte" end

  local sbuf = ensure_buf()
  if not sbuf or not api.nvim_buf_is_valid(sbuf) or not api.nvim_buf_is_loaded(sbuf) then
    return nil, "scratch page unavailable"
  end

  local win, show_err = show_scratch_window(sbuf)
  if not win then return nil, show_err or "cannot show scratch page" end

  local norm = text:gsub("\r\n", "\n"):gsub("\r", "\n")
  local lines = vim.split(norm, "\n", { plain = true })

  local line_count = api.nvim_buf_line_count(sbuf)
  local is_empty = line_count == 1 and api.nvim_buf_get_lines(sbuf, 0, 1, false)[1] == ""
  local cursor = api.nvim_win_get_cursor(win)
  local inserted_line

  break_undo(sbuf)
  if is_empty then
    api.nvim_buf_set_lines(sbuf, 0, 1, false, lines)
    inserted_line = 1
  else
    local row = math.max(1, math.min(line_count, cursor[1]))
    api.nvim_buf_set_lines(sbuf, row, row, false, lines)
    inserted_line = row + 1
  end
  break_undo(sbuf)

  pcall(api.nvim_win_set_cursor, win, { inserted_line, 0 })
  last_view = api.nvim_win_call(win, fn.winsaveview)
  if not conflict then
    schedule_save(AUTOSAVE_MS)
  end
  state.touch("buffers", "cursor", "scratch")
  return { line = inserted_line }
end

local function is_nonneg_int(v)
  return type(v) == "number" and v >= 0 and v < 2 ^ 31 and v == math.floor(v)
end

local function is_pos_int(v)
  return type(v) == "number" and v >= 1 and v < 2 ^ 31 and v == math.floor(v)
end

--- Replaces the entire scratch page content as one single undo step when `instance`, `buf`,
--- and `changedtick` all match (rechecked inside the buffer callback immediately before mutation).
--- Accepts `{ tick, instance, buf, text, show? }` or `{ tick, instance, buf, file, show? }`
--- (private 0600 file in runtime dir).
function M.replace(args)
  if is_busy_mode() then return nil, "busy" end
  if not scratch_path then return nil, "no scratch page" end
  if type(args) ~= "table" then return nil, "bad replace request" end

  if not is_nonneg_int(args.tick) then
    return nil, "missing or invalid tick"
  end
  if type(args.instance) ~= "string" or args.instance == "" then
    return nil, "missing or invalid instance"
  end
  if not is_pos_int(args.buf) then
    return nil, "missing or invalid buf"
  end

  local inst = current_instance()
  if not inst or args.instance ~= inst then
    return nil, "instance_changed"
  end

  local sbuf = ensure_buf()
  if not sbuf or not api.nvim_buf_is_valid(sbuf) or not api.nvim_buf_is_loaded(sbuf) then
    return nil, "scratch page unavailable"
  end
  if sbuf ~= args.buf then
    return nil, "changed"
  end

  local cur_tick = api.nvim_buf_get_changedtick(sbuf)
  if cur_tick ~= args.tick then
    return nil, "changed"
  end

  local text
  if args.file ~= nil then
    local err
    text, err = read_private_file(args.file)
    if not text then return nil, err end
  elseif type(args.text) == "string" then
    if #args.text > MAX_TRANSFER_BYTES then return nil, "replace text exceeds 1 MiB" end
    text = args.text
  else
    return nil, "missing replace text"
  end

  if #text == 0 or text:match("^%s*$") ~= nil then
    return nil, "empty replace text"
  end
  if #text > MAX_TRANSFER_BYTES then
    return nil, "replace text exceeds 1 MiB"
  end
  if text:find("%z") then
    return nil, "replace text contains NUL byte"
  end

  -- Recheck before showing scratch window so a stale call never switches windows.
  if current_instance() ~= args.instance then
    return nil, "instance_changed"
  end
  if not api.nvim_buf_is_valid(sbuf) or not api.nvim_buf_is_loaded(sbuf)
    or sbuf ~= scratch_buf or sbuf ~= args.buf or not buf_matches_scratch(sbuf) then
    return nil, "changed"
  end
  cur_tick = api.nvim_buf_get_changedtick(sbuf)
  if cur_tick ~= args.tick then
    return nil, "changed"
  end

  local norm = text:gsub("\r\n", "\n"):gsub("\r", "\n")
  if norm:sub(-1) == "\n" then
    norm = norm:sub(1, -2)
  end
  local lines = vim.split(norm, "\n", { plain = true })

  local old_lines = api.nvim_buf_get_lines(sbuf, 0, -1, false)
  local same = #old_lines == #lines
  if same then
    for i = 1, #lines do
      if old_lines[i] ~= lines[i] then
        same = false
        break
      end
    end
  end

  if same then
    local before_tree = fn.undotree(sbuf)
    local prev_seq = type(before_tree) == "table" and before_tree.seq_cur or 0
    return { tick = cur_tick, seq = prev_seq, prev_seq = prev_seq, changed = false, instance = inst, buf = sbuf }
  end

  local win = nil
  if args.show ~= false then
    local show_err
    win, show_err = show_scratch_window(sbuf)
    if not win then return nil, show_err or "cannot show scratch page" end
  end
  local cursor = win and api.nvim_win_get_cursor(win) or nil

  -- Re-verify immediately before mutation inside the buffer callback in case BufEnter hooks mutated the buffer.
  local mut_err = nil
  local prev_seq = 0
  local after_seq = 0
  local after_tick = cur_tick
  api.nvim_buf_call(sbuf, function()
    if is_busy_mode() then
      mut_err = "busy"
      return
    end
    if current_instance() ~= args.instance then
      mut_err = "instance_changed"
      return
    end
    if not api.nvim_buf_is_valid(sbuf) or not api.nvim_buf_is_loaded(sbuf)
      or sbuf ~= scratch_buf or sbuf ~= args.buf or not buf_matches_scratch(sbuf) then
      mut_err = "changed"
      return
    end
    if api.nvim_buf_get_changedtick(sbuf) ~= args.tick then
      mut_err = "changed"
      return
    end

    local before_tree = fn.undotree(sbuf)
    prev_seq = type(before_tree) == "table" and before_tree.seq_cur or 0
    local orig_eol = vim.bo[sbuf].endofline == true
    local orig_fixeol = vim.bo[sbuf].fixendofline == true
    local keep_eol = orig_eol
    local keep_fixeol = orig_eol and orig_fixeol or false

    break_undo(sbuf)
    api.nvim_buf_set_lines(sbuf, 0, -1, false, lines)
    break_undo(sbuf)

    vim.bo[sbuf].endofline = keep_eol
    vim.bo[sbuf].fixendofline = keep_fixeol

    after_tick = api.nvim_buf_get_changedtick(sbuf)
    local after_tree = fn.undotree(sbuf)
    after_seq = type(after_tree) == "table" and after_tree.seq_cur or 0
    remember_eol_state(prev_seq, keep_eol, keep_fixeol)
    remember_eol_state(after_seq, keep_eol, keep_fixeol)
  end)

  if mut_err then
    return nil, mut_err
  end

  if win and api.nvim_win_is_valid(win) and api.nvim_win_get_buf(win) == sbuf then
    local next_row = cursor and math.max(1, math.min(#lines, cursor[1])) or 1
    pcall(api.nvim_win_set_cursor, win, { next_row, 0 })
    last_view = api.nvim_win_call(win, fn.winsaveview)
  end
  if not conflict then
    schedule_save(AUTOSAVE_MS)
  end
  state.touch("buffers", "cursor", "scratch")
  return { tick = after_tick, seq = after_seq, prev_seq = prev_seq, changed = true, instance = inst, buf = sbuf }
end

--- Undoes one exact scratch replacement when `instance`, `buf`, `changedtick`, and `undotree().seq_cur`
--- all still match (rechecked inside the buffer callback immediately before mutation).
--- Refuses with `"changed"` / `"instance_changed"` if any later edit, restart, or manual undo occurred.
function M.undo_to(args)
  if is_busy_mode() then return nil, "busy" end
  if not scratch_path then return nil, "no scratch page" end
  if type(args) ~= "table" then return nil, "bad undo request" end

  if not is_nonneg_int(args.tick) or not is_nonneg_int(args.seq) or not is_nonneg_int(args.prev_seq)
    or args.seq == args.prev_seq or type(args.instance) ~= "string" or args.instance == ""
    or not is_pos_int(args.buf) then
    return nil, "bad undo arguments"
  end

  local inst = current_instance()
  if not inst or args.instance ~= inst then
    return nil, "instance_changed"
  end

  local sbuf = ensure_buf()
  if not sbuf or not api.nvim_buf_is_valid(sbuf) or not api.nvim_buf_is_loaded(sbuf) then
    return nil, "scratch page unavailable"
  end
  if sbuf ~= args.buf then
    return nil, "changed"
  end

  local cur_tick = api.nvim_buf_get_changedtick(sbuf)
  local ut = fn.undotree(sbuf)
  local cur_seq = type(ut) == "table" and ut.seq_cur or -1
  if cur_tick ~= args.tick or cur_seq ~= args.seq then
    return nil, "changed"
  end

  local win, show_err = show_scratch_window(sbuf)
  if not win then return nil, show_err or "cannot show scratch page" end

  local undo_err = nil
  local ok_u, err_u = pcall(api.nvim_buf_call, sbuf, function()
    if is_busy_mode() then
      undo_err = "busy"
      return
    end
    if current_instance() ~= args.instance then
      undo_err = "instance_changed"
      return
    end
    if not api.nvim_buf_is_valid(sbuf) or not api.nvim_buf_is_loaded(sbuf)
      or sbuf ~= scratch_buf or sbuf ~= args.buf or not buf_matches_scratch(sbuf) then
      undo_err = "changed"
      return
    end
    if api.nvim_buf_get_changedtick(sbuf) ~= args.tick then
      undo_err = "changed"
      return
    end
    local ut2 = fn.undotree(sbuf)
    local cur_seq2 = type(ut2) == "table" and ut2.seq_cur or -1
    if cur_seq2 ~= args.seq then
      undo_err = "changed"
      return
    end
    vim.cmd("silent undo " .. tostring(args.prev_seq))
    restore_eol_for_seq(sbuf)
  end)
  if not ok_u then
    return nil, clean_vim_error(err_u)
  end
  if undo_err then
    return nil, undo_err
  end

  local after_ut = fn.undotree(sbuf)
  local after_seq = type(after_ut) == "table" and after_ut.seq_cur or -1
  local after_tick = api.nvim_buf_get_changedtick(sbuf)
  if api.nvim_win_is_valid(win) and api.nvim_win_get_buf(win) == sbuf then
    last_view = api.nvim_win_call(win, fn.winsaveview)
  end
  if not conflict then
    schedule_save(AUTOSAVE_MS)
  end
  state.touch("buffers", "cursor", "scratch")
  return { tick = after_tick, seq = after_seq, instance = inst, buf = sbuf }
end

-- Startup -------------------------------------------------------------------------------------------

local function stop_all()
  stop_save_timer()
  undo_refresh_tick = nil
  undo_refresh_seq = nil
  clear_fcs()
  clear_write_cmd()
  if watch_timer then pcall(watch_timer.stop, watch_timer) end
  if watch_handle then pcall(watch_handle.stop, watch_handle) end
end

local function open_start_page()
  local initial = api.nvim_get_current_buf()
  local drop_initial = is_empty_unnamed(initial)

  local sbuf = ensure_buf()
  if not sbuf then
    scratch_path = nil
    scratch_raw_dir = nil
    scratch_base = nil
    stop_all()
    touch()
    return
  end

  if fn.argc(-1) == 0 then
    local win = state.file_win()
    if not win then
      for _, w in ipairs(api.nvim_tabpage_list_wins(0)) do
        if api.nvim_win_get_config(w).relative == "" and vim.bo[api.nvim_win_get_buf(w)].buftype == "" then
          win = w
          break
        end
      end
    end
    if win then
      api.nvim_set_current_win(win)
      if api.nvim_get_current_buf() ~= sbuf then
        editor.without_swap_question(function()
          vim.cmd.buffer({ count = sbuf })
        end)
      end
    end
    if drop_initial and initial ~= sbuf and api.nvim_buf_is_valid(initial) and #fn.win_findbuf(initial) == 0 then
      pcall(api.nvim_buf_delete, initial, { force = true })
    end
  end

  start_watch()
  state.touch("buffers", "cursor", "scratch")
end

function M.setup(given)
  editor = given
  pcall(function()
    local rpc = require("tenant_editor.rpc")
    rpc.register("insert", M.insert)
    rpc.register("replace", M.replace)
    rpc.register("undo_to", M.undo_to)
  end)
  local raw = vim.env.TENANT_EDITOR_SCRATCH or ""
  if raw == "" or raw:sub(1, 1) ~= "/" or raw:sub(-1) == "/" or raw:find("[%z\r\n]") then return end
  local norm = fn.fnamemodify(raw, ":p")
  if norm:sub(-1) == "/" then return end
  local base = vim.fs.basename(norm)
  local dir = vim.fs.dirname(norm)
  if not dir or dir == "" or not is_valid_scratch_name(base) then
    vim.schedule(function() warn_line("Scratch refused: invalid name " .. tostring(base)) end)
    return
  end

  scratch_raw_dir = dir
  scratch_base = base
  if uv.fs_lstat(scratch_raw_dir) then
    local valid, resolved, reason = validate_scratch_target(false)
    if not valid then
      scratch_raw_dir = nil
      scratch_base = nil
      if reason then vim.schedule(function() warn_line("Scratch refused: " .. reason) end) end
      return
    end
    scratch_path = resolved
  else
    scratch_path = norm
  end

  save_timer = uv.new_timer()

  state.provide("scratch", M.state)

  local group = api.nvim_create_augroup("tenant_editor_scratch", { clear = true })
  fcs_group = api.nvim_create_augroup("tenant_editor_scratch_fcs", { clear = true })
  write_group = api.nvim_create_augroup("tenant_editor_scratch_write", { clear = true })

  if vim.v.vim_did_enter == 1 then
    pcall(open_start_page)
  else
    api.nvim_create_autocmd("VimEnter", { group = group, once = true, nested = true, callback = function() pcall(open_start_page) end })
  end

  api.nvim_create_autocmd("CmdlineLeave", {
    group = group,
    callback = function()
      if fn.getcmdtype() ~= ":" or vim.v.event.abort then return end
      local parsed = parse_last_cmd(fn.getcmdline())
      if parsed then
        pending_cmd = { cmd = parsed.cmd, bang = parsed.bang == true }
        vim.schedule(function() pending_cmd = nil end)
      end
    end,
  })

  vim.keymap.set("n", "ZQ", function()
    zq_pending = true
    vim.schedule(function() zq_pending = false end)
    vim.cmd("quit!")
  end, { silent = true, desc = "Quit without saving" })

  api.nvim_create_autocmd("QuitPre", { group = group, nested = true, callback = on_quit_pre })

  api.nvim_create_autocmd("BufFilePost", {
    group = group,
    nested = true,
    callback = function(ev)
      if rebinding or ev.buf ~= scratch_buf then return end
      if buf_matches_scratch(ev.buf) then return end
      rebinding = true
      pcall(function()
        detach_buf(ev.buf)
        ensure_buf()
      end)
      rebinding = false
    end,
  })

  api.nvim_create_autocmd({ "TextChanged", "TextChangedI", "TextChangedP" }, {
    group = group,
    callback = function(ev)
      if ev.buf ~= scratch_buf then return end
      if not verify_scratch_buf() then return end
      restore_eol_for_seq(ev.buf)
      if conflict then return end
      schedule_save(AUTOSAVE_MS)
    end,
  })

  api.nvim_create_autocmd("BufLeave", {
    group = group,
    nested = true,
    callback = function(ev)
      if in_buf_leave or ev.buf ~= scratch_buf then return end
      if not verify_scratch_buf() then return end
      if api.nvim_get_current_buf() == scratch_buf then
        last_view = fn.winsaveview()
      end
      in_buf_leave = true
      pcall(M.save)
      in_buf_leave = false
    end,
  })

  -- Guard partial writes (:1,1w!), appends (:w! >>), and cross-buffer writes targeting scratch_path.
  api.nvim_create_autocmd({ "BufWritePre", "FileWritePre", "FileAppendPre" }, {
    group = group,
    command = "if !empty(v:lua.require('tenant_editor.scratch')._guard_write(expand('<afile>'))) | throw v:lua.require('tenant_editor.scratch')._last_write_err() | endif",
  })

  api.nvim_create_autocmd({ "BufReadPost", "FileChangedShellPost" }, {
    group = group,
    callback = function(ev)
      if ev.buf ~= scratch_buf or not buf_matches_scratch(ev.buf) then return end
      stop_save_timer()
      clear_eol_states()
      sync_loaded_eol(ev.buf)
      reload_seq = reload_seq + 1
      local valid, resolved = validate_scratch_target(false)
      if valid and resolved == scratch_path then
        disk_snap = read_disk_snapshot(scratch_path)
        if conflict then
          conflict = false
          touch()
        end
      end
      state.touch("buffers")
    end,
  })

  api.nvim_create_autocmd({ "FocusGained", "BufEnter", "InsertLeave" }, {
    group = group,
    callback = function(ev)
      if ev.buf == scratch_buf then vim.schedule(check_external_change) end
    end,
  })

  api.nvim_create_autocmd("VimLeavePre", {
    group = group,
    nested = true,
    callback = function()
      if in_vim_leave then return end
      in_vim_leave = true
      pcall(M.save)
      pcall(refresh_undo_file, scratch_buf)
      stop_all()
      in_vim_leave = false
    end,
  })
end

return M
