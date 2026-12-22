-- footer.lua: one row of key hints at the bottom of the grid, for the current mode. chrome.lua shows
-- it as the global status line while the app draws the status bar itself.
local M = {}
local fn = vim.fn

-- { keys, text, lhs }: a hint with `lhs` shows only where that mapping exists, so plain Neovim names
-- no LazyVim key. The first hints matter most: a narrow window drops the last ones.
local HINTS = {
  n = {
    { "<leader>", "menu", "<leader>?" },
    { "<leader>sk", "all keys", "<leader>sk" },
    { ":help", "help" },
    { "i", "edit" },
    { "u", "undo" },
    { "^R", "redo" },
    { "/", "search" },
    { "p", "paste" },
    { ":w", "save" },
    { ":q", "close" },
    { "<leader>ff", "find file", "<leader>ff" },
    { "<leader>ap", "Pickr", "<leader>ap" },
  },
  i = {
    { "Esc", "normal mode" },
    { "^R +", "paste" },
    { "^N", "complete" },
    { "^W", "delete word" },
    { "^U", "delete line" },
    { "^O", "one command" },
  },
  x = {
    { "y", "copy" },
    { "d", "cut" },
    { "p", "replace" },
    { "Esc", "cancel" },
    { ">", "indent" },
    { "<", "outdent" },
    { "<leader>as", "send", "<leader>as" },
  },
  c = {
    { "Enter", "run" },
    { "Tab", "complete" },
    { "Up", "history" },
    { "Esc", "cancel" },
  },
  t = { { "^\\ ^N", "normal mode" } },
}

local function group(mode)
  local first = mode:sub(1, 1)
  if first == "v" or first == "V" or first == "\22" then return "x" end
  if first == "R" then return "i" end
  if first == "s" or first == "S" or first == "\19" then return "i" end
  return HINTS[first] and first or "n"
end

-- "<leader>sk" as a person types it: "Space s k".
local function typed(keys)
  local rest = keys:match("^<leader>(.*)$")
  if not rest then return keys end
  local leader = vim.g.mapleader or "\\"
  return ((leader == " " and "Space" or leader) .. rest:gsub(".", " %0"))
end

--- The hints of `mode` that fit in `width` cells: a list of { keys, text }.
function M.hints(mode, width)
  local name, used, shown = group(mode), 1, {}
  for _, hint in ipairs(HINTS[name]) do
    if not hint[3] or fn.maparg(hint[3], name) ~= "" then
      local keys = typed(hint[1])
      used = used + fn.strdisplaywidth(keys .. " " .. hint[2]) + 2
      if used > width then break end
      shown[#shown + 1] = { keys, hint[2] }
    end
  end
  return shown
end

--- The value of 'statusline' (|stl-%{%|).
function M.line()
  local parts = {}
  for _, hint in ipairs(M.hints(vim.api.nvim_get_mode().mode, vim.o.columns)) do
    parts[#parts + 1] = ("%%#Special#%s %%#Comment#%s"):format(hint[1]:gsub("%%", "%%%%"), hint[2])
  end
  return " " .. table.concat(parts, "  ")
end

M.STATUSLINE = "%{%v:lua.require'tenant_editor.footer'.line()%}"

return M
