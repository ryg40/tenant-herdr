-- chrome.lua: with the feature `chrome` the app draws the tab line and the status line itself, so
-- this module turns them off in the grid. The command line and the messages stay in the grid.
local M = {}
local api = vim.api

-- Without a status line Neovim moves the ruler into the command line: the app shows the position too.
local OFF = { showtabline = 0, laststatus = 0, ruler = false }
local on = false
local kept = {} -- the values to restore

-- A status line plugin, or the person, may set an option again: the new value is then the one to restore.
local function hold()
  if not on then return end
  for name, off in pairs(OFF) do
    if vim.o[name] ~= off then
      kept[name] = vim.o[name]
      vim.o[name] = off
    end
  end
end

--- Turns the bars of the grid off (true), or back to what they were (false).
function M.set(value)
  if value == on then return end
  on = value
  if on then return hold() end
  for name, before in pairs(kept) do vim.o[name] = before end
  kept = {}
end

function M.setup()
  local group = api.nvim_create_augroup("tenant_editor_chrome", {})
  api.nvim_create_autocmd("OptionSet", { group = group, pattern = vim.tbl_keys(OFF), callback = hold })
  -- OptionSet does not come for a config that runs at the start or inside an event.
  api.nvim_create_autocmd("VimEnter", { group = group, callback = vim.schedule_wrap(hold) })
  api.nvim_create_autocmd("User", { group = group, pattern = { "VeryLazy", "LazyLoad" }, callback = vim.schedule_wrap(hold) })
end

return M
