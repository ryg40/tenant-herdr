-- session.lua: the open files and the windows of the space come back after a restart.
--
-- The session file is the output of :mksession. It is written after changes and at the exit, always
-- through a temporary file and a rename, so a crash leaves the last complete one.
local M = {}
local api, fn, uv = vim.api, vim.fn, vim.uv

local SAVE_MS = 3000
-- No terminals (a restart must not run their programs again) and no empty or plugin windows.
local PARTS = "buffers,curdir,folds,help,tabpages,winsize"

local editor -- tenant_editor
local path
local ready = false -- true after the start: an exit before that must not replace the session
local timer, waiting = nil, false

local function session_path(key)
  local home = vim.env.XDG_STATE_HOME or ""
  if home:sub(1, 1) ~= "/" then home = vim.env.HOME .. "/.local/state" end
  return vim.fs.joinpath(home, "tenant-herdr-nvim", "sessions", key .. ".vim")
end

--- Writes the session file. Gives false when that fails; the earlier file stays then.
function M.save()
  if not ready then return false end
  local temporary = path .. ".tmp"
  local parts, this_session = vim.o.sessionoptions, vim.v.this_session
  vim.o.sessionoptions = PARTS
  local ok = pcall(api.nvim_cmd, { cmd = "mksession", bang = true, args = { temporary }, magic = { file = false, bar = false } }, {})
  vim.o.sessionoptions, vim.v.this_session = parts, this_session
  return ok and uv.fs_rename(temporary, path) or false
end

local function save_soon()
  if not ready or waiting then return end
  waiting = true
  timer:start(SAVE_MS, 0, vim.schedule_wrap(function()
    waiting = false
    M.save()
  end))
end

local function nothing_open()
  return fn.argc(-1) == 0 and api.nvim_buf_get_name(0) == "" and not vim.bo.modified
    and api.nvim_buf_line_count(0) == 1 and api.nvim_buf_get_lines(0, 0, 1, false)[1] == ""
end

-- The session file is a Vim script. Only a complete file of :mksession runs.
local function complete(file)
  local ok, lines = pcall(fn.readfile, file)
  return ok and lines[1] == "let SessionLoad = 1" and vim.startswith(lines[#lines] or "", '" vim: set ft=vim')
end

local function load()
  if not uv.fs_stat(path) or not nothing_open() then return end
  if not complete(path) then
    uv.fs_rename(path, path .. ".bad")
    editor.warn("The saved session was damaged: " .. fn.fnamemodify(path, ":t") .. ".bad")
    return
  end
  editor.without_swap_question(function()
    -- `silent!`: one file that does not open must not stop the rest.
    api.nvim_cmd({ cmd = "source", args = { path }, magic = { file = false, bar = false }, mods = { emsg_silent = true } }, {})
  end)
  vim.g.SessionLoad = nil -- a script that stopped half way leaves it, and plugins wait for its end
end

function M.setup(given, key)
  if key == "" then return end
  editor, path, timer = given, session_path(key), uv.new_timer()
  fn.mkdir(vim.fs.dirname(path), "p", 448) -- 0700

  local group = api.nvim_create_augroup("tenant_editor_session", {})
  local function start()
    pcall(load)
    ready = true
  end
  if vim.v.vim_did_enter == 1 then
    start()
  else
    -- nested: the files of the session need their own events (the file type, a language server).
    api.nvim_create_autocmd("VimEnter", { group = group, once = true, nested = true, callback = start })
  end
  api.nvim_create_autocmd({ "BufAdd", "BufDelete", "BufEnter", "BufWritePost", "WinNew", "WinClosed", "TabClosed", "DirChanged" }, {
    group = group,
    callback = save_soon,
  })
  api.nvim_create_autocmd("VimLeavePre", { group = group, callback = M.save })
end

return M
