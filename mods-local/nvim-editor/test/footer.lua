-- Run by footer.test.js: nvim --headless --clean -l footer.lua <mod>/nvim
vim.opt.runtimepath:prepend(arg[1])
local api, eq = vim.api, assert
local function same(got, want, what)
  eq(vim.deep_equal(got, want), ("%s: got %s, want %s"):format(what, vim.inspect(got), vim.inspect(want)))
end
local function keys(text) api.nvim_feedkeys(vim.keycode(text), "mx", false) end

-- Copy on select. The provider of this test keeps what it gets.
local clip
vim.g.clipboard = {
  name = "test",
  copy = { ["+"] = function(lines, kind) clip = { lines, kind } end, ["*"] = function() end },
  paste = { ["+"] = function() return clip end, ["*"] = function() return {} end },
}
require("tenant_editor.copy").setup()
api.nvim_buf_set_lines(0, 0, -1, false, { "one two", "three four", "   ", "five" })
local function release(select, name)
  clip = nil
  keys("<Esc>" .. select .. (name or "<LeftRelease>") .. "l<Esc>") -- the later keys change nothing
  return clip and clip[1]
end
same(release("gg0vj"), { "one two", "t" }, "characters")
same(release("gg0wve", "<2-LeftRelease>"), { "two" }, "double click")
same(release("ggV", "<3-LeftRelease>"), { "one two", "" }, "line")
same(release("gg0<C-v>jl"), { "on", "th", "" }, "block")
same(release("G0vggj0"), { "three four", "   ", "f" }, "backwards")
same(release("3G0vl"), nil, "blanks leave the clipboard alone")
same(release("gg0"), nil, "a click without a selection")

-- Footer.
local footer = require("tenant_editor.footer")
local function names(mode, width)
  return vim.tbl_map(function(hint) return hint[1] end, footer.hints(mode, width))
end
same(names("n", 25), { ":help", "i" }, "a narrow window keeps the first hints")
eq(not vim.tbl_contains(names("n", 500), "Space"), "no LazyVim key without its mapping")
vim.g.mapleader = " "
for _, lhs in ipairs({ "<leader>?", "<leader>sk" }) do vim.keymap.set("n", lhs, "<Nop>") end
same(vim.list_slice(names("n", 500), 1, 3), { "Space", "Space s k", ":help" }, "the help menu comes first")
same(names("i", 500)[1], "Esc", "insert")
for _, mode in ipairs({ "v", "V", "\22" }) do same(names(mode, 500)[1], "y", "visual") end
same(names("c", 500)[1], "Enter", "command line")
same(names("no", 500)[1], "Space", "an operator waits: the normal hints")

-- chrome.lua shows the footer and gives the old values back.
local chrome = require("tenant_editor.chrome")
vim.o.laststatus, vim.go.statusline = 2, "mine"
vim.cmd.split()
vim.wo.statusline = "of this window"
chrome.setup()
chrome.set(true)
same({ vim.o.laststatus, vim.go.statusline }, { 3, footer.STATUSLINE }, "on")
local drawn = api.nvim_eval_statusline(vim.go.statusline, { maxwidth = 500 })
eq(drawn.str:find("Space menu  Space s k all keys  :help help", 1, true), drawn.str)
chrome.set(false)
same({ vim.o.laststatus, vim.go.statusline, vim.wo.statusline }, { 2, "mine", "of this window" }, "off")
print("footer ok")
