-- Herdr passes -u <mod>/nvim/init.lua. This is not stdpath("config").
local root = vim.fs.dirname(vim.fn.fnamemodify(debug.getinfo(1, "S").source:sub(2), ":p"))
vim.opt.runtimepath:prepend(root)
local ok, features = pcall(vim.json.decode, vim.env.TENANT_EDITOR_FEATURES or "{}")
if not ok or type(features) ~= "table" then
  features = {}
end

local lazy = false
if features.lazyvim ~= false then
  local rtp, packpath, loadplugins, notify = vim.o.runtimepath, vim.o.packpath, vim.o.loadplugins, vim.notify
  local loaded = pcall(function()
    require("config.lazy").start(root, features)
  end)
  lazy = loaded
  if not loaded then
    vim.o.runtimepath, vim.o.packpath, vim.o.loadplugins, vim.notify = rtp, packpath, loadplugins, notify
    vim.notify("No LazyVim: plain Nvim")
  end
end

-- Apply after LazyVim's defaults. The space plugin owns the session and bars.
vim.opt.termguicolors = true
vim.opt.mouse = "a"
vim.opt.signcolumn = "yes"
vim.opt.showmode = false
-- Soft wrap at word boundaries; a wrapped line keeps its indent. Off leaves the base config's value.
if features.wrap ~= false then
  vim.opt.wrap = true
  vim.opt.linebreak = true
  vim.opt.breakindent = true
end
if not lazy then
  vim.opt.fillchars:append({ eob = " " })
  vim.opt.autoread = true
  vim.api.nvim_create_autocmd({ "FocusGained", "BufEnter" }, {
    callback = function(event)
      if vim.bo[event.buf].buftype == "" then vim.cmd("silent! checktime " .. event.buf) end
    end,
  })
end

-- Inherit the terminal's foreground and background, also after a theme change.
local function grid()
  for _, name in ipairs({ "Normal", "NormalNC", "SignColumn", "EndOfBuffer" }) do
    vim.api.nvim_set_hl(0, name, {})
  end
  -- The row of key hints (tenant_editor/footer.lua) has no band of its own.
  if features.chrome ~= false then vim.api.nvim_set_hl(0, "StatusLine", {}) end
end
-- The TUI can detect a light background after init.lua and reset the palette.
vim.api.nvim_create_autocmd({ "ColorScheme", "VimEnter" }, { callback = vim.schedule_wrap(grid) })
vim.api.nvim_create_autocmd("OptionSet", { pattern = "background", callback = vim.schedule_wrap(grid) })
grid()
vim.opt.autowrite = false
vim.opt.shortmess:append("IcCFW")
vim.opt.cmdheight = 1
if vim.fn.has("nvim-0.12") == 1 then
  vim.opt.autocomplete = true
end
require("tenant_editor").setup()
