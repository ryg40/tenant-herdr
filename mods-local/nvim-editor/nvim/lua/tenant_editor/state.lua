-- state.lua: writes the state file of the space, which the app draws its bars from
-- (the reader: _lib/editor/state-read.js).
--
-- An event only marks a field as changed. One timer then collects the changed fields and writes the
-- file, at most one time each WRITE_MS. The file is complete at each moment: the text goes into a
-- temporary file in the same folder, and a rename puts it in place.
--
-- Another module adds its part with provide(name, fn) and calls touch(name) after a change.
local M = {}
local api, fn, uv = vim.api, vim.fn, vim.uv

local WRITE_MS = 80
local MAX_BYTES = 512 * 1024
local LIMITS = { buffers = 200, marks = 50, comment = 8000, text = 200 }

local path -- the state file; nil while the plugin is off
-- The command line, the messages and the breadcrumbs stay in the grid: their fields are always empty.
local fields = {
  v = 1, key = "", pid = fn.getpid(), cwd = "", mode = "n", tick = 0, buffers = {}, cursor = { line = 0, col = 0, lines = 0 },
  diagnostics = { error = 0, warn = 0, info = 0, hint = 0 }, branch = vim.NIL, lsp = {}, breadcrumbs = {},
  cmdline = vim.NIL, message = vim.NIL, pickr = { on = false, marks = {} }, scratch = vim.NIL,
}
local collectors = {} -- field -> function that gives its value now
local dirty = {} -- fields whose collector must run
local failed = {} -- fields whose collector failed one time
local timer, armed
local seq, last_body, last_run = 0, nil, -math.huge

-- The file ------------------------------------------------------------------------------------------

-- Matches any text and gives it back with each byte that is no UTF-8 replaced by U+FFFD.
local UTF8
do
  local P, R = vim.lpeg.P, vim.lpeg.R
  local more = R("\128\191")
  local good = R("\0\127") ^ 1 + R("\194\223") * more
    + (P("\224") * R("\160\191") + R("\225\236", "\238\239") * more + P("\237") * R("\128\159")) * more
    + (P("\240") * R("\144\191") + R("\241\243") * more + P("\244") * R("\128\143")) * more * more
  UTF8 = vim.lpeg.Cs((good ^ 1 + P(1) / "\239\191\189") ^ 0)
end

--- `value` as JSON. A file name may hold any byte, but JSON is UTF-8.
function M.json(value)
  return UTF8:match(vim.json.encode(value))
end

local function clip(text, characters)
  return #text <= characters and text or fn.strcharpart(text, 0, characters)
end

local function scratch_id()
  local ok, scratch = pcall(require, "tenant_editor.scratch")
  return ok and type(scratch) == "table" and scratch.id and scratch.id() or nil
end

-- The fields as JSON below MAX_BYTES: first the comments get shorter, then the list of files.
local function body()
  local text = M.json(fields)
  if #text < MAX_BYTES then return text end
  local small = vim.deepcopy(fields)
  local sid = scratch_id()
  for _, mark in ipairs(small.pickr.marks) do mark.comment = clip(mark.comment, LIMITS.text) end
  text = M.json(small)
  while #text >= MAX_BYTES and #small.buffers > 1 do
    local half, place = math.floor(#small.buffers / 2), 0
    small.buffers = vim.tbl_filter(function(entry)
      place = place + 1
      return entry.current or entry.id == sid or place <= half
    end, small.buffers)
    if #small.buffers > half then
      local drop = #small.buffers
      while drop > 1 and (small.buffers[drop].current or small.buffers[drop].id == sid) do drop = drop - 1 end
      table.remove(small.buffers, drop)
    end
    text = M.json(small)
  end
  return text
end

local function write()
  local text = body()
  if text == last_body then return end
  local temporary = path .. ".tmp"
  local file = uv.fs_open(temporary, "w", 384) -- 0600
  if not file then return end
  local whole = ('{"seq":%d,'):format(seq + 1) .. text:sub(2)
  local written = uv.fs_write(file, whole)
  uv.fs_close(file)
  if written == #whole and uv.fs_rename(temporary, path) then
    seq, last_body = seq + 1, text
  else
    uv.fs_unlink(temporary)
  end
end

-- The loop ------------------------------------------------------------------------------------------

local function collect()
  local names = dirty
  dirty = {}
  for name in pairs(names) do
    local ok, value = pcall(collectors[name])
    if ok then
      fields[name] = value == nil and vim.NIL or value
    elseif not failed[name] then -- the field keeps its last value
      failed[name] = true
      local editor = require("tenant_editor")
      editor.warn("No " .. name .. " for the app: " .. editor.reason(value))
    end
  end
end

local function now() return uv.hrtime() / 1e6 end

local run

local function arm()
  if not path or armed then return end
  armed = true
  timer:start(math.max(0, math.ceil(WRITE_MS - (now() - last_run))), 0, vim.schedule_wrap(run))
end

run = function()
  armed = false
  if not path then return end
  if now() - last_run < WRITE_MS then return arm() end -- a timer can be early
  collect()
  write()
  last_run = now()
end

--- Marks fields as changed: their functions run soon. Also for loop callbacks (|api-fast|).
function M.touch(...)
  for _, name in ipairs({ ... }) do
    if collectors[name] then
      dirty[name] = true
      arm()
    end
  end
end

--- `collector()` gives the table that becomes the field `name`.
function M.provide(name, collector)
  collectors[name] = collector
  if name == "pickr" then
    collectors[name] = function()
      local given = collector()
      local marks = vim.list_slice(given.marks, 1, LIMITS.marks)
      return vim.tbl_extend("force", given, {
        marks = vim.tbl_map(function(mark)
          return vim.tbl_extend("force", mark, { comment = clip(mark.comment or "", LIMITS.comment), text = clip(mark.text or "", LIMITS.text) })
        end, marks),
      })
    end
  end
  M.touch(name)
end

-- The fields ----------------------------------------------------------------------------------------

--- True for a buffer that holds a file of the person (also a new one with no name yet).
function M.is_file(buf)
  return api.nvim_buf_is_valid(buf) and vim.bo[buf].buflisted and vim.bo[buf].buftype == ""
end

local last_win

local function shows_file(win)
  return api.nvim_win_is_valid(win) and api.nvim_win_get_tabpage(win) == api.nvim_get_current_tabpage()
    and api.nvim_win_get_config(win).relative == "" and M.is_file(api.nvim_win_get_buf(win))
end

--- The window with the file that the person works on: the current window, or the last one in this tab
--- page while the focus is in a picker, a help page or a list. Nil when there is none.
function M.file_win()
  local win = api.nvim_get_current_win()
  if shows_file(win) then
    last_win = win
  elseif last_win and not shows_file(last_win) then
    last_win = nil
  end
  return last_win
end

local function file_buf()
  local win = M.file_win()
  return win and api.nvim_win_get_buf(win)
end

function collectors.cwd() return fn.getcwd() end

function collectors.mode() return api.nvim_get_mode().mode end

function collectors.buffers()
  local current, sid, list = file_buf(), scratch_id(), {}
  fields.tick = current and api.nvim_buf_get_changedtick(current) or 0
  for _, buf in ipairs(api.nvim_list_bufs()) do
    local file = api.nvim_buf_get_name(buf)
    -- The empty buffer of an empty window is no file, until somebody types into it.
    if M.is_file(buf) and (file ~= "" or vim.bo[buf].modified) then
      local entry = {
        id = buf, path = file, name = file == "" and "[No Name]" or fn.fnamemodify(file, ":t"),
        modified = vim.bo[buf].modified, current = buf == current, filetype = vim.bo[buf].filetype,
      }
      if buf == sid then
        table.insert(list, 1, entry)
        if #list > LIMITS.buffers then table.remove(list) end
      elseif #list < LIMITS.buffers then
        list[#list + 1] = entry
      elseif entry.current then
        list[#list] = entry
      end
    end
  end
  return list
end

-- Line and column count from 1; the column counts characters. All 0: no file shows.
function collectors.cursor()
  local win = M.file_win()
  if not win then return { line = 0, col = 0, lines = 0 } end
  local at = fn.getcursorcharpos(win)
  return { line = at[2], col = at[3], lines = api.nvim_buf_line_count(api.nvim_win_get_buf(win)) }
end

-- The diagnostics and the language servers of the current file.
function collectors.diagnostics()
  local buf, level = file_buf(), vim.diagnostic.severity
  local count = buf and vim.diagnostic.count(buf) or {}
  return { error = count[level.ERROR] or 0, warn = count[level.WARN] or 0, info = count[level.INFO] or 0, hint = count[level.HINT] or 0 }
end

function collectors.lsp()
  local buf = file_buf()
  return buf and vim.tbl_map(function(client) return client.name end, vim.lsp.get_clients({ bufnr = buf })) or {}
end

-- The branch comes from the file HEAD of the repository: no process, and a watch on its folder tells
-- when another program (an agent in a terminal) switches the branch.
local head, watch

local function read(file)
  local handle = io.open(file, "r")
  local text = handle and handle:read(1024) or ""
  if handle then handle:close() end
  return text
end

local function find_head()
  local dot = vim.fs.find(".git", { path = fn.getcwd(), upward = true })[1]
  if dot and fn.isdirectory(dot) == 0 then -- a worktree or a submodule: the file names the folder
    local folder = read(dot):match("^gitdir: ([^\r\n]+)")
    dot = folder and (folder:sub(1, 1) == "/" and folder or vim.fs.joinpath(vim.fs.dirname(dot), folder))
  end
  local file = dot and vim.fs.joinpath(dot, "HEAD")
  if file == head then return end
  head = file
  watch:stop()
  if dot then
    watch:start(dot, {}, function(_, name)
      if name == "HEAD" then M.touch("branch") end
    end)
  end
end

function collectors.branch()
  find_head()
  local text = head and read(head) or ""
  local branch = text:match("^ref: refs/heads/([^\r\n]+)")
  if branch == ".invalid" then return nil end -- the reftable format keeps no branch in this file
  return branch or text:match("^%x%x%x%x%x%x%x%x")
end

-- Events --------------------------------------------------------------------------------------------

local EVENTS = {
  { { "BufAdd", "BufDelete", "BufWipeout", "BufFilePost", "BufWritePost", "FileType", "CursorHold" }, { "buffers", "pickr" } },
  { { "BufEnter", "WinEnter", "TabEnter", "SessionLoadPost" }, { "buffers", "cursor", "diagnostics", "lsp", "pickr" } },
  { { "TextChanged", "TextChangedI", "TextChangedP" }, { "buffers", "cursor", "pickr" } },
  { { "CursorMoved", "CursorMovedI" }, { "cursor" } },
  { { "ModeChanged" }, { "mode" } },
  { { "DiagnosticChanged" }, { "diagnostics" } },
  { { "DirChanged" }, { "cwd", "branch" } },
  { { "FocusGained" }, { "branch" } },
}

--- Starts to write `file`. `key`: the key of the space.
function M.setup(file, key)
  fn.mkdir(vim.fs.dirname(file), "p", 448) -- 0700
  path, timer, watch, fields.key = file, uv.new_timer(), uv.new_fs_event(), key

  local group = api.nvim_create_augroup("tenant_editor_state", {})
  local function on(events, names, pattern)
    api.nvim_create_autocmd(events, { group = group, pattern = pattern, callback = function() M.touch(unpack(names)) end })
  end
  for _, entry in ipairs(EVENTS) do on(entry[1], entry[2]) end
  -- Neovim 0.13 removed BufModifiedSet; before it, OptionSet does not come for this flag.
  if fn.has("nvim-0.13") == 1 then on("OptionSet", { "buffers" }, "modified") else on("BufModifiedSet", { "buffers" }) end
  -- LspDetach comes before the client goes.
  api.nvim_create_autocmd({ "LspAttach", "LspDetach" }, {
    group = group,
    callback = function() vim.defer_fn(function() M.touch("lsp") end, 50) end,
  })
  api.nvim_create_autocmd("VimLeavePre", { group = group, callback = M.stop })

  M.touch(unpack(vim.tbl_keys(collectors)))
end

--- Stops, and removes the file: a missing file means "no editor".
function M.stop()
  if not path then return end
  uv.fs_unlink(path)
  path = nil
  timer:stop()
  watch:stop()
end

return M
