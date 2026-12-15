-- Run by pickr.test.js in a fresh home. Stub only the two plugin hooks.
local api = vim.api
if vim.fn.has("nvim-0.12") == 0 then
  vim.fn.writefile({}, "unsupported")
  return
end
vim.opt.rtp:prepend(arg[1])
local ops, state = {}, {}
package.loaded["tenant_editor.rpc"] = { register = function(name, f) ops[name] = f end }
package.loaded["tenant_editor.state"] = { provide = function(name, f) state[name] = f end }
local marks = require("tenant_editor.marks")
marks.setup()
require("tenant_editor.pickr").setup()
require("tenant_editor.prompt").setup()

local function keys(input) api.nvim_feedkeys(vim.keycode(input), "xt", false) end
local function notes() return state.pickr().marks end
local buf = api.nvim_get_current_buf()
api.nvim_buf_set_name(buf, "notes.txt")
api.nvim_buf_set_lines(buf, 0, -1, false, { "header", "", "  one", "  two", "", "tail" })
api.nvim_win_set_cursor(0, { 3, 0 })
local pressed = false
vim.keymap.set("n", "]", function() pressed = true end, { buffer = buf })
local old_mouse = vim.o.mousemoveevent
keys("<leader>ap")
keys("][cFirst<C-CR>")
assert(not pressed and notes()[1].comment == "First")
local id = notes()[1].id
keys("<CR>")
api.nvim_buf_set_lines(0, 0, -1, false, { "Edited" })
keys("<CR>")
api.nvim_buf_set_lines(buf, 2, 2, false, { "new", "" })
local saved = notes()
assert(#saved == 1 and saved[1].id == id and saved[1].comment == "Edited")
assert(saved[1].from == 5 and saved[1].to == 6 and saved[1].text == "  one\n  two")
vim.cmd.TenantPickr("off")
keys("]")
assert(pressed and vim.o.mousemoveevent == old_mouse)
api.nvim_buf_delete(buf, { force = true })
assert(#notes() == 0)

buf = api.nvim_get_current_buf()
api.nvim_buf_set_name(buf, "batch.txt")
local lines = {}
for i = 1, 51 do lines[i] = "line " .. i end
api.nvim_buf_set_lines(buf, 0, -1, false, lines)
local function save(i, text) return marks.save({ buf = buf, from = i, to = i }, text) end
for i = 1, 50 do assert(save(i, "keep " .. i)) end
assert(not save(51, "overflow"))
saved = notes()
assert(#saved == 50)
for i, item in ipairs(saved) do assert(item.comment == "keep " .. i) end
assert(not save(1, ("a"):rep(8001)))
assert(notes()[1].comment == "keep 1")
for i = 1, 24 do assert(save(i, ("a"):rep(8000))) end
assert(not save(25, ("a"):rep(8000)))
assert(notes()[25].comment == "keep 25")
assert(ops.marks_clear().ok)

-- The message exceeds the byte limit but not the character limit.
local large = ("é"):rep(4000)
for i = 13, 1, -1 do assert(save(i, large)) end
saved = notes()
assert(not ops.send({ mode = "now" }))
assert(vim.deep_equal(notes(), saved))
assert(ops.mark_remove({ id = saved[13].id }).ok)
local outbox = vim.env.TENANT_EDITOR_OUTBOX
vim.env.TENANT_EDITOR_OUTBOX = nil
assert(not ops.send({ mode = "queue" }))
assert(#notes() == 12)
vim.env.TENANT_EDITOR_OUTBOX = outbox
keys("<leader>aq")
assert(#notes() == 0)
assert(vim.wait(3000, function() return vim.uv.fs_stat("seen") ~= nil end, 5))
keys("<leader>aq")
assert(not ops.send({ mode = "queue" }))
