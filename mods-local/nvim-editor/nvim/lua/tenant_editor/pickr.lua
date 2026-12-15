-- One selection in the active file window. Only the saved notes survive the
-- toggle. The scratch window is adapted from lua/herdr-nvim/ui.lua
-- (MIT, ChmaraX/herdr-nvim 7c6af25).
local M = {}
local api, fn = vim.api, vim.fn
local marks = require("tenant_editor.marks")
local ns = api.nvim_create_namespace("tenant_editor.pickr")
local on, previous_mouse = false, nil
local active, selection, editor

-- All ranges here use one-based, inclusive lines. Ignore expression nodes,
-- and skip parents that would select exactly the same lines as their child.
local structures = {
  function_declaration = true, function_definition = true, function_item = true,
  function_expression = true, method_definition = true, method_declaration = true, arrow_function = true,
  class = true, class_definition = true, class_declaration = true, class_body = true, class_specifier = true,
  block = true, statement_block = true, compound_statement = true,
  paragraph = true, list_item = true, list = true, block_quote = true,
  table_row = true, pipe_table_row = true, pipe_table_header = true, pipe_table = true,
  section = true, atx_heading = true, setext_heading = true, fenced_code_block = true,
}

local function tree_blocks(buf, row, col)
  local parser = vim.treesitter.get_parser(buf)
  if not parser then return end
  parser:parse({ row - 1, row })
  local first = fn.getline(row):find("%S") or 1
  local node = vim.treesitter.get_node({ bufnr = buf, pos = { row - 1, math.max(col, first - 1) } })
  local blocks = {}
  while node do
    if structures[node:type()] then
      local start, _, stop, byte = node:range()
      local from, to = start + 1, stop + (byte > 0 and 1 or 0)
      local child = blocks[#blocks]
      if from <= row and to >= row and (not child or from < child.from or to > child.to) then
        blocks[#blocks + 1] = { buf = buf, from = from, to = to }
      end
    end
    node = node:parent()
  end
  if #blocks > 0 then return blocks end
end

local function paragraph(buf, row)
  -- A move inside a long paragraph needs no second scan of the same lines.
  if selection and selection.fallback and selection.buf == buf and selection.tick == api.nvim_buf_get_changedtick(buf) then
    local prev = selection.blocks[1]
    if prev.from <= row and row <= prev.to then return prev end
  end
  local a, b = row, row
  if fn.getline(row):find("%S") then
    while a > 1 and fn.getline(a - 1):find("%S") do a = a - 1 end
    while fn.getline(b + 1):find("%S") do b = b + 1 end
  end
  return { buf = buf, from = a, to = b }
end

-- Grow across blank lines through siblings, up to their enclosing header.
-- Do the longer scan only on `]`, never on each mouse movement.
local function indent_parent(child)
  local a, b = child.from, child.to
  local indent = fn.indent(a)
  for i = a + 1, b do
    if fn.getline(i):find("%S") then indent = math.min(indent, fn.indent(i)) end
  end
  local prev = fn.prevnonblank(a - 1)
  while prev > 0 and fn.indent(prev) >= indent do
    a, prev = prev, fn.prevnonblank(prev - 1)
  end
  if prev > 0 then a = prev end
  local next_line = fn.nextnonblank(b + 1)
  while next_line > 0 and fn.indent(next_line) >= indent do
    b, next_line = next_line, fn.nextnonblank(next_line + 1)
  end
  if a < child.from or b > child.to then return { buf = child.buf, from = a, to = b } end
end

local function select_at(buf, row, col, cursor)
  local ok, blocks = pcall(tree_blocks, buf, row, col)
  local fallback = not ok or not blocks
  if fallback then blocks = { paragraph(buf, row) } end
  return {
    buf = buf, blocks = blocks, fallback = fallback, level = 1,
    cursor = cursor, tick = api.nvim_buf_get_changedtick(buf), row = row, col = col,
  }
end

-- Also used by Send when Pickr is off. A mouse hover never moves the cursor.
function M.current()
  local buf = api.nvim_get_current_buf()
  if vim.bo[buf].buftype ~= "" then return end
  local cursor = api.nvim_win_get_cursor(0)
  if not on then return select_at(buf, cursor[1], cursor[2], cursor).blocks[1] end
  if not selection or selection.buf ~= buf or selection.tick ~= api.nvim_buf_get_changedtick(buf)
    or not vim.deep_equal(selection.cursor, cursor) then
    selection = select_at(buf, cursor[1], cursor[2], cursor)
  end
  return selection.blocks[selection.level]
end

local function draw()
  if not active then return end
  api.nvim_buf_clear_namespace(active.buf, ns, 0, -1)
  if fn.mode() ~= "n" or active.buf ~= api.nvim_get_current_buf() then return end
  local block = M.current()
  if not block then return end
  api.nvim_buf_set_extmark(block.buf, ns, block.from - 1, 0, {
    end_row = block.to, end_col = 0, hl_group = "Visual", hl_eol = true, priority = 80,
    virt_text = { { " Pickr ", "Title" } }, virt_text_pos = "right_align",
  })
end

local function hover()
  local mouse = fn.getmousepos()
  if mouse.winid ~= api.nvim_get_current_win() or mouse.line == 0 or mouse.column == 0 then return end
  local row, col = mouse.line, mouse.column - 1
  if selection and selection.row == row and (selection.fallback or selection.col == col) then return end
  selection = select_at(active.buf, row, col, api.nvim_win_get_cursor(0))
  draw()
end

local function step(dir)
  local child = M.current()
  if not child then return end
  local i = selection.level + dir
  if dir > 0 and not selection.blocks[i] and selection.fallback then
    selection.blocks[i] = indent_parent(child)
  end
  if selection.blocks[i] then selection.level = i end
  draw()
end

local function comment()
  local block = M.current()
  if not block then return end
  local tick = selection.tick
  local _, old = marks.at(block)
  local buf = api.nvim_create_buf(false, true)
  vim.bo[buf].bufhidden = "wipe"
  api.nvim_buf_set_lines(buf, 0, -1, false, vim.split(old or "", "\n", { plain = true }))
  local width = math.max(1, math.min(64, vim.o.columns - 4))
  local win = api.nvim_open_win(buf, true, {
    relative = "editor", width = width, height = math.max(1, math.min(5, vim.o.lines - 4)),
    row = math.max(0, vim.o.lines - 9), col = math.floor((vim.o.columns - width) / 2),
    style = "minimal", border = "rounded", title = " Pickr comment ",
    footer = " Ctrl+Enter saves. Esc cancels. ",
  })
  local function close()
    vim.cmd.stopinsert()
    api.nvim_win_close(win, true)
  end
  local function save()
    if not api.nvim_buf_is_loaded(block.buf) or api.nvim_buf_get_changedtick(block.buf) ~= tick then
      vim.notify("The block changed. Copy your comment before you cancel.", vim.log.levels.WARN)
      return
    end
    local text = table.concat(api.nvim_buf_get_lines(buf, 0, -1, false), "\n")
    local id, reason = marks.save(block, text)
    if not id then vim.notify(reason, vim.log.levels.WARN); return end
    close()
  end
  vim.keymap.set({ "n", "i" }, "<C-CR>", save, { buffer = buf })
  vim.keymap.set("n", "<CR>", save, { buffer = buf })
  vim.keymap.set({ "n", "i" }, "<Esc>", close, { buffer = buf })
  vim.cmd.startinsert({ bang = true })
end

local function remove()
  local block = M.current()
  if block then marks.remove(marks.at(block)) end
end

local bindings = {
  ["]"] = function() step(1) end, ["["] = function() step(-1) end,
  ["<CR>"] = comment, c = comment, ["<BS>"] = remove, ["0"] = remove, ["<MouseMove>"] = hover,
}

-- Save only local maps: a global map becomes visible again by itself. Do not
-- overwrite a newer binding that another plugin installed while Pickr was on.
local function leave()
  if not active then return end
  local buf = active.buf
  api.nvim_buf_clear_namespace(buf, ns, 0, -1)
  for key, callback in pairs(bindings) do
    if fn.maparg(key, "n", false, true).callback == callback then
      vim.keymap.del("n", key, { buffer = buf })
      if active.saved[key] then fn.mapset("n", false, active.saved[key]) end
    end
  end
  active = nil
end

local function enter()
  local buf = api.nvim_get_current_buf()
  if active or vim.bo[buf].buftype ~= "" then return end
  active = { buf = buf, saved = {} }
  for key, callback in pairs(bindings) do
    local old = fn.maparg(key, "n", false, true)
    if old.buffer == 1 then active.saved[key] = old end
    vim.keymap.set("n", key, callback, { buffer = buf, nowait = true, silent = true })
  end
  draw()
end

local function set(value)
  if value == nil then value = not on end
  if type(value) ~= "boolean" then return nil, "bad pickr switch" end
  if value and editor and editor.feature and not editor.feature("pickr") then return nil, "Pickr is disabled." end
  if value == on then return { ok = true } end
  on = value
  local group = api.nvim_create_augroup("TenantEditorReticle", { clear = true })
  if on then
    previous_mouse, vim.o.mousemoveevent = vim.o.mousemoveevent, true
    api.nvim_create_autocmd("BufEnter", { group = group, callback = enter })
    api.nvim_create_autocmd("BufLeave", { group = group, callback = leave })
    api.nvim_create_autocmd({ "CursorMoved", "ModeChanged", "TextChanged" }, { group = group, callback = draw })
    enter()
  else
    leave()
    vim.o.mousemoveevent = previous_mouse
    selection = nil
  end
  marks.touch()
  return { ok = true }
end

function M.setup(host)
  editor = host
  pcall(function()
    require("tenant_editor.state").provide("pickr", function() return { on = on, marks = marks.list() } end)
  end)
  pcall(function() require("tenant_editor.rpc").register("pickr", function(args) return set(args.on) end) end)
  local group = api.nvim_create_augroup("TenantEditorPickr", { clear = true })
  api.nvim_create_autocmd("User", {
    group = group, pattern = "TenantEditorFeatures",
    callback = function()
      if on and editor and editor.feature and not editor.feature("pickr") then set(false) end
    end,
  })
  api.nvim_create_user_command("TenantPickr", function(opts)
    local values = { on = true, off = false }
    if opts.args ~= "" and values[opts.args] == nil then
      vim.notify("Use :TenantPickr [on|off]", vim.log.levels.WARN)
      return
    end
    local _, err = set(values[opts.args])
    if err then vim.notify(err, vim.log.levels.WARN) end
  end, { nargs = "?", complete = function() return { "on", "off" } end })
  vim.keymap.set("n", "<leader>ap", "<Cmd>TenantPickr<CR>", { desc = "Toggle Pickr" })
end

return M
