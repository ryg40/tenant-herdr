-- Locations adapted from lua/herdr-nvim/prompt.lua (MIT, ChmaraX/herdr-nvim 7c6af25).
-- One send writes one request. Only the controller decides when to deliver it.
local M = {}
local api, fn, uv = vim.api, vim.fn, vim.uv
local marks = require("tenant_editor.marks")
local pickr = require("tenant_editor.pickr")
local serial = 0
local last, editor

local function format(items)
  local prefix = fn.getcwd():gsub("/$", "") .. "/"
  local sections = {}
  for i, item in ipairs(items) do
    local path = item.path ~= "" and item.path or "[No Name]"
    if vim.startswith(path, prefix) then path = path:sub(#prefix + 1) end
    -- A Markdown excerpt can itself contain a fence.
    local width = 3
    for run in item.text:gmatch("`+") do width = math.max(width, #run + 1) end
    local fence = string.rep("`", width)
    sections[i] = table.concat({ ("%s:%d-%d"):format(path, item.from, item.to), item.comment,
      fence, item.text, fence }, "\n")
  end
  return "Editor notes:\n" .. table.concat(sections, "\n\n")
end

local function publish(outbox, key, item)
  local sec, usec = uv.gettimeofday()
  local ms = sec * 1000 + math.floor(usec / 1000)
  local final
  repeat
    serial = serial + 1
    item.id = ("%s--%d-%d%06d"):format(key, ms, fn.getpid(), serial)
    final = outbox .. "/" .. item.id .. ".json"
  until not uv.fs_lstat(final)

  local data = vim.json.encode(item)
  local fd, temp = uv.fs_mkstemp(outbox .. "/.tmp-XXXXXX")
  if not fd then return nil, temp end
  local written, err = uv.fs_write(fd, data, 0)
  local closed, close_err = uv.fs_close(fd)
  if written == #data and closed then
    local moved
    moved, err = uv.fs_rename(temp, final)
    if moved then return true end
  end
  uv.fs_unlink(temp)
  return nil, err or close_err or "incomplete write"
end

local function current(range)
  if vim.bo.buftype ~= "" then return end
  local mode = fn.mode()
  if range then return { buf = api.nvim_get_current_buf(), from = range.line1, to = range.line2 } end
  if mode == "v" or mode == "V" or mode == "\22" then
    local a, b = fn.line("v"), fn.line(".")
    return { buf = api.nvim_get_current_buf(), from = math.min(a, b), to = math.max(a, b) }
  end
  return pickr.current()
end

local function send(mode, range)
  if mode ~= "now" and mode ~= "queue" then return nil, "Use :TenantSend now or :TenantSend queue." end
  if editor and editor.feature and not editor.feature(mode == "queue" and "queue" or "enabled") then
    return nil, "This editor action is disabled."
  end
  local outbox, key = vim.env.TENANT_EDITOR_OUTBOX, vim.env.TENANT_EDITOR_KEY
  if not outbox or outbox:sub(1, 1) ~= "/" then return nil, "Set TENANT_EDITOR_OUTBOX to an absolute folder." end
  if not key or not key:match("^[a-zA-Z0-9_-]+$") then return nil, "Invalid TENANT_EDITOR_KEY." end

  local items = marks.list()
  local block = current(range)
  -- After the marks are consumed, a second press must not send the same
  -- selection as an unmarked excerpt. Moving to a new block or editing re-arms it.
  local selection = block and { block.buf, block.from, block.to, api.nvim_buf_get_changedtick(block.buf) }
  if #items == 0 then
    if not block or vim.deep_equal(selection, last) then return nil, "no marks" end
    local item = marks.snapshot(block, "m0", "")
    if not item.text:find("%S") then return nil, "no marks" end
    items = { item }
  end
  local text = format(items)
  if #text >= 100000 then return nil, "Keep the message below 100000 UTF-8 bytes. The marks remain." end
  if text:find("%z") then return nil, "Cannot send a NUL byte. The marks remain." end
  local state = package.loaded["tenant_editor.state"]
  -- The state writer replaces invalid bytes for display. Do not silently
  -- change a path, comment or excerpt in a message to the coordinator.
  if type(state) == "table" and state.json and state.json(text) ~= vim.json.encode(text) then
    return nil, "Cannot send invalid UTF-8. The marks remain."
  end
  local ids = {}
  for i, item in ipairs(items) do ids[i] = item.id end
  local ok, err = publish(outbox, key, { v = 1, mode = mode, text = text, marks = ids })
  if not ok then return nil, "Cannot write the outbox: " .. err end
  last = selection
  for _, id in ipairs(ids) do marks.remove(id) end
  return { ok = true }
end

-- The app-side RPC, both mappings and the command use the same send path.
local function request(mode, range)
  local result, err = send(mode, range)
  if err then
    if editor and editor.warn then editor.warn(err) else vim.notify(err, vim.log.levels.WARN) end
  else
    vim.notify(mode == "now" and "Send request saved." or "Queue request saved.")
  end
  return result, err
end

function M.setup(host)
  editor = host
  pcall(function() require("tenant_editor.rpc").register("send", function(args) return request(args.mode) end) end)
  api.nvim_create_user_command("TenantSend", function(opts)
    request(opts.args, opts.range > 0 and opts or nil)
  end, { nargs = 1, range = true, complete = function() return { "now", "queue" } end })
  vim.keymap.set({ "n", "x" }, "<leader>as", function() request("now") end, { desc = "Send to coordinator now" })
  vim.keymap.set({ "n", "x" }, "<leader>aq", function() request("queue") end, { desc = "Queue for coordinator" })
end

return M
