-- chrome.lua: with the feature `chrome` the app draws the tab line and the status line itself, so
-- this module turns the tab line off in the grid and puts the key hints (footer.lua) in the place of
-- the status line. The command line and the messages stay in the grid.
local M = {}
local api = vim.api

-- One status line for all windows; a window with a status line of its own (quickfix) keeps it. The app shows the position, so the ruler is off.
local OFF = { showtabline = 0, laststatus = 3, ruler = false, statusline = require("tenant_editor.footer").STATUSLINE }
local on = false
local kept = {} -- the values to restore

-- A status line plugin, or the person, may set an option again: the new value is then the one to restore.
local function hold()
  if not on then return end
  for name, off in pairs(OFF) do
    if vim.go[name] ~= off then
      kept[name] = vim.go[name]
      vim.go[name] = off
    end
  end
end

--- Turns the bars of the grid off (true), or back to what they were (false).
function M.set(value)
  if value == on then return end
  on = value
  -- LazyVim's lualine, loaded only with the native bars off, writes the option again on a timer.
  if package.loaded.lualine then require("lualine").hide({ place = { "statusline" }, unhide = not on }) end
  if on then return hold() end
  for name, before in pairs(kept) do vim.go[name] = before end
  kept = {}
end

function M.setup()
  local group = api.nvim_create_augroup("tenant_editor_chrome", {})
  api.nvim_create_autocmd("OptionSet", { group = group, pattern = vim.tbl_keys(OFF), callback = hold })
  api.nvim_create_autocmd({ "ModeChanged", "VimResized" }, {
    group = group,
    callback = function() if on then vim.cmd.redrawstatus() end end,
  })
  -- OptionSet does not come for a config that runs at the start or inside an event.
  api.nvim_create_autocmd("VimEnter", { group = group, callback = vim.schedule_wrap(hold) })
  api.nvim_create_autocmd("User", { group = group, pattern = { "VeryLazy", "LazyLoad" }, callback = vim.schedule_wrap(hold) })
end

return M
