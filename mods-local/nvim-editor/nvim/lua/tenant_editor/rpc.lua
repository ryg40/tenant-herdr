-- rpc.lua: the commands of the app (the caller: _lib/editor/rpc.js).
--
-- The app runs `nvim --server <socket> --remote-expr "v:lua.require'tenant_editor.rpc'.call('<hex>')"`.
-- The argument is one JSON object in hexadecimal digits. A path stays data on the whole way: it goes
-- into the API as a string and never into a command line.
local M = {}
local api, fn, uv = vim.api, vim.fn, vim.uv
local state = require("tenant_editor.state")
local editor, key -- tenant_editor, and the key of the space

-- Bump this and PROTOCOL in sync.js when an op or a reply field changes.
local PROTOCOL = 1
local MAX_HEX = 2 * 1024 * 1024
local MAX_TEXT = 1024 * 1024

local function make_instance_token()
  local hex = nil
  if uv.random then
    local ok, bytes = pcall(uv.random, 8)
    if ok and type(bytes) == "string" and #bytes == 8 then
      hex = bytes:gsub(".", function(c) return string.format("%02x", c:byte()) end)
    end
  end
  if not hex then
    math.randomseed((uv.hrtime() % 2147483647) + fn.getpid())
    hex = string.format("%08x%08x", math.random(0, 0x7fffffff), math.random(0, 0x7fffffff))
  end
  return string.format("%d-%s-%s", fn.getpid(), tostring(uv.hrtime()), hex)
end

local INSTANCE = make_instance_token()

--- Unique token identifying this Neovim process instance across restarts.
function M.instance()
  return INSTANCE
end

local ops = {}

--- Adds an op. `handler(args)` gives a table with the fields of the reply (or nil), or nil and an error text.
function M.register(op, handler)
  ops[op] = handler
end

local function whole(value)
  return type(value) == "number" and value >= 1 and value < 2 ^ 31 and value == math.floor(value)
end

-- Puts `buf` into the current window. nvim_win_set_buf() would not do: Neovim asks no SwapExists
-- event for it, so a left swap file stops it with a question.
local function put(buf)
  vim.cmd.buffer({ count = buf })
end

-- Shows `buf` in the window of the files: never in a picker, a help page, a list or a pinned window.
local function show(buf)
  if api.nvim_get_mode().mode:find("^[iRt]") then vim.cmd.stopinsert() end
  local function takes(win)
    return win and api.nvim_win_get_config(win).relative == "" and not vim.wo[win].winfixbuf
      and vim.bo[api.nvim_win_get_buf(win)].buftype == ""
  end
  local win = state.file_win()
  if not takes(win) then win = vim.iter(api.nvim_tabpage_list_wins(0)):find(takes) end
  if win then
    api.nvim_set_current_win(win)
  else
    api.nvim_open_win(api.nvim_create_buf(false, true), true, { split = "above", win = -1 })
  end
  if api.nvim_get_current_buf() ~= buf then put(buf) end
end

local function buffer_of(id)
  if whole(id) and state.is_file(id) then return id end
end

--- Opens the file `path` (absolute). `line` and `col` count from 1; `col` counts characters.
function ops.open(args)
  local path, line, col = args.path, args.line, args.col
  if type(path) ~= "string" or path:sub(1, 1) ~= "/" or path:find("%z") then return nil, "bad path" end
  if line ~= nil and not whole(line) or col ~= nil and not whole(col) then return nil, "bad position" end
  local stat = uv.fs_stat(path)
  if not stat then return nil, "no such file" end
  -- A folder, and a pipe or a device that Neovim would read for ever.
  if stat.type ~= "file" then return nil, "not a file" end

  local ok, result = editor.without_swap_question(function()
    local buf = fn.bufadd(path)
    vim.bo[buf].buflisted = true
    show(buf)
    return buf
  end)
  if not ok then return nil, editor.reason(result) end
  if line then
    fn.setcursorcharpos(line, col or 1)
    vim.cmd.normal({ "zvzz", bang = true })
  end
  return { id = result }
end

--- Reads a loaded file buffer without entering it. Count UTF-8 bytes before copying any lines.
function ops.text(args)
  local buf = buffer_of(args.id)
  if not buf or not api.nvim_buf_is_loaded(buf) then return nil, "no such buffer" end
  local size = api.nvim_buf_get_offset(buf, api.nvim_buf_line_count(buf))
  if size > MAX_TEXT then return nil, "buffer exceeds 1 MiB" end
  local text = table.concat(api.nvim_buf_get_lines(buf, 0, -1, false), "\n")
  -- The offset counts buffer bytes, including any final newline, not the bytes of a later save.
  if #text < size then text = text .. "\n" end
  return {
    path = api.nvim_buf_get_name(buf),
    tick = api.nvim_buf_get_changedtick(buf),
    text = text,
    instance = INSTANCE,
    buf = buf,
  }
end

--- Shows the buffer `id`.
function ops.buffer(args)
  local buf = buffer_of(args.id)
  if not buf then return nil, "no such buffer" end
  local ok, message = editor.without_swap_question(function() show(buf) end)
  if not ok then return nil, editor.reason(message) end
end

--- Closes the buffer `id`, and keeps the windows. A buffer with unsaved changes stays.
function ops.close(args)
  local buf = buffer_of(args.id)
  if not buf then return nil, "no such buffer" end
  local ok_scratch, scratch = pcall(require, "tenant_editor.scratch")
  if ok_scratch and type(scratch) == "table" and scratch.is_scratch and scratch.is_scratch(buf) then
    return nil, "scratch"
  end
  if vim.bo[buf].modified then return nil, "modified" end
  if require("tenant_editor.marks").has(buf) then return nil, "marks" end
  local other
  for _, info in ipairs(fn.getbufinfo({ buflisted = 1 })) do
    if info.bufnr ~= buf and state.is_file(info.bufnr) and (not other or info.lastused > other.lastused) then other = info end
  end
  local ok, message = editor.without_swap_question(function()
    for _, win in ipairs(other and fn.win_findbuf(buf) or {}) do
      api.nvim_win_call(win, function() put(other.bufnr) end)
    end
    vim.cmd.bdelete({ count = buf })
  end)
  if not ok then return nil, editor.reason(message) end
end

function ops.features(args)
  editor.set_features(args)
end

--- Tells the app which space this Neovim belongs to: it must not trust the socket alone.
function ops.ping()
  local version = vim.version()
  return {
    key = key,
    protocol = PROTOCOL,
    pid = fn.getpid(),
    instance = INSTANCE,
    version = ("%d.%d.%d"):format(version.major, version.minor, version.patch),
  }
end

local function run(hex)
  if type(hex) ~= "string" or #hex > MAX_HEX or #hex % 2 ~= 0 or hex:find("%X") then return nil, "bad request" end
  local text = hex:gsub("..", function(digits) return string.char(tonumber(digits, 16)) end)
  local ok, args = pcall(vim.json.decode, text, { luanil = { object = true, array = true } })
  if not ok or type(args) ~= "table" or type(args.op) ~= "string" then return nil, "bad request" end
  local handler = ops[args.op]
  if not handler then return nil, "unknown op" end
  return handler(args)
end

--- Runs one command; always gives a JSON object: `{"ok":true,...}` or `{"error":"..."}`.
function M.call(hex)
  local ok, reply, message = pcall(run, hex)
  state.touch("pickr") -- an op of another module may have changed the marks
  if not ok then
    reply = { error = require("tenant_editor").reason(reply) }
  elseif message then
    reply = { error = message }
  else
    reply = vim.tbl_extend("keep", { ok = true }, reply or {})
  end
  return state.json(reply)
end

function M.setup(given, space_key)
  editor, key = given, space_key
end

return M
