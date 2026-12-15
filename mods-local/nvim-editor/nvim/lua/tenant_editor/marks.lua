-- Whole-line store and decorations adapted from lua/herdr-nvim/comments.lua and
-- lua/herdr-nvim/ui.lua (MIT, ChmaraX/herdr-nvim 7c6af25).
local M = {}
local api = vim.api
local ns = api.nvim_create_namespace("tenant_editor.marks")
local store, serial = {}, 0
local MAX_MARKS, MAX_COMMENT, MAX_TEXT = 50, 8000, 200

-- The editor coalesces changes into its next state file. The hooks are optional
-- when a person loads just the Lua modules in a plain Neovim.
function M.touch()
  pcall(function() require("tenant_editor.state").touch("pickr") end)
end

-- The end is the start of the next line. Its zero-based row is also the
-- inclusive one-based last line. Replacing a range can cross its two anchors.
local function range(entry)
  local buf = entry.buf
  if not api.nvim_buf_is_loaded(buf) then return end
  local pos = api.nvim_buf_get_extmark_by_id(buf, ns, entry.anchor, { details = true })
  if not pos[1] then return end
  local a, b = pos[1], pos[3].end_row
  local last = api.nvim_buf_line_count(buf)
  local from = math.min(last, math.min(a, b) + 1)
  return from, math.min(last, math.max(from, a, b))
end

function M.has(buf)
  for _, entry in pairs(store) do
    if entry.buf == buf then return true end
  end
  return false
end

function M.at(block)
  for id, entry in pairs(store) do
    if entry.buf == block.buf then
      local from, to = range(entry)
      if from == block.from and to == block.to then return id, entry.comment end
    end
  end
end

function M.save(block, comment)
  if not comment:find("%S") then return nil, "Enter a comment first." end
  if comment:find("%z") then return nil, "Remove the NUL byte from the comment." end
  local chars = vim.str_utfindex(comment, "utf-32")
  if chars > MAX_COMMENT then return nil, "A comment can have at most 8000 characters." end
  local id = M.at(block)
  local count, total = 0, chars
  for key, entry in pairs(store) do
    count = count + 1
    if key ~= id then total = total + entry.chars end
  end
  if not id and count >= MAX_MARKS then return nil, "Send or remove a mark first. The limit is 50." end
  if total >= 200000 then return nil, "Keep all comments together below 200000 characters." end

  if not id then
    serial = serial + 1
    id = "m" .. serial
    -- Inserting lines immediately above or below does not extend the mark.
    local anchor = api.nvim_buf_set_extmark(block.buf, ns, block.from - 1, 0, {
      end_row = block.to, end_col = 0, right_gravity = true, end_right_gravity = false,
      hl_group = "CursorLine", hl_eol = true, priority = 40,
      virt_text = { { " Note ", "Special" } },
    })
    store[id] = { buf = block.buf, anchor = anchor }
  end
  store[id].comment, store[id].chars = comment, chars
  M.touch()
  return id
end

-- Read the current contents, not the text at the time of the comment. Never
-- copy a whole function or section just to take its first 200 characters.
function M.snapshot(block, id, comment)
  local start = block.from - 1
  local lines = api.nvim_buf_get_lines(block.buf, start, math.min(block.to, start + MAX_TEXT), false)
  local text = table.concat(lines, "\n")
  return {
    id = id, path = api.nvim_buf_get_name(block.buf), from = block.from, to = block.to,
    comment = comment, text = text:sub(1, vim.str_byteindex(text, "utf-32", MAX_TEXT, false)),
  }
end

local function resolve(id, entry)
  local from, to = range(entry)
  if not from then return entry.unloaded end
  return M.snapshot({ buf = entry.buf, from = from, to = to }, id, entry.comment)
end

function M.list()
  local items = {}
  for id, entry in pairs(store) do
    items[#items + 1] = resolve(id, entry)
  end
  table.sort(items, function(a, b)
    if a.path ~= b.path then return a.path < b.path end
    if a.from ~= b.from then return a.from < b.from end
    if a.to ~= b.to then return a.to < b.to end
    return a.id < b.id
  end)
  return items
end

function M.remove(id)
  local entry = store[id]
  if not entry then return false end
  if api.nvim_buf_is_valid(entry.buf) then api.nvim_buf_del_extmark(entry.buf, ns, entry.anchor) end
  store[id] = nil
  M.touch()
  return true
end

function M.setup()
  local group = api.nvim_create_augroup("TenantEditorMarks", { clear = true })
  -- :edit! also fires BufUnload. Keep a snapshot while the lines are
  -- unavailable, then read the live extmark again when the file returns.
  api.nvim_create_autocmd({ "BufUnload", "BufReadPost", "BufDelete", "BufWipeout" }, {
    group = group,
    callback = function(ev)
      local changed = false
      for id, entry in pairs(store) do
        if entry.buf == ev.buf then
          if ev.event == "BufUnload" then
            entry.unloaded = resolve(id, entry)
          elseif ev.event == "BufReadPost" then
            entry.unloaded = nil
          elseif ev.event == "BufWipeout" or entry.unloaded then
            -- BufDelete without an unload can just mean :set nobuflisted.
            store[id] = nil
          end
          changed = true
        end
      end
      if changed then M.touch() end
    end,
  })
  pcall(function()
    local rpc = require("tenant_editor.rpc")
    rpc.register("mark_remove", function(args)
      if not M.remove(args.id) then return nil, "no such mark" end
      return { ok = true }
    end)
    rpc.register("marks_clear", function()
      for id in pairs(store) do M.remove(id) end
      return { ok = true }
    end)
  end)
end

return M
