-- Only scripts/nvim-editor setup runs this headless entry point. Do not load the
-- user's project, any downloaded plugin or a plugin's build script during restore.
assert(vim.env.NVIM_APPNAME == "tenant-herdr-nvim")
vim.go.loadplugins = true -- nvim -l disables the plugin loader
vim.opt.rtp:prepend(vim.fn.stdpath("data") .. "/lazy/lazy.nvim")
local spec = {}
for name, plugin in pairs(vim.json.decode(arg[2])) do
  table.insert(spec, {
    plugin.repo,
    name = name,
    branch = plugin.branch,
    commit = plugin.commit,
    lazy = true,
    build = false,
    submodules = false,
  })
end

local lazy = require("lazy")
lazy.setup({
  spec = spec,
  lockfile = arg[1],
  checker = { enabled = false },
  install = { missing = false },
  local_spec = false,
  pkg = { enabled = false },
  rocks = { enabled = false },
  headless = { process = false, colors = false },
  concurrency = 4,
})

-- Restore existing checkouts before installing the missing pins. :Lazy restore
-- alone skips missing plugins, and install alone can rewrite pins for old ones.
lazy.restore({ wait = true, show = false })
assert(not require("lazy.manage.checker").has_errors(), "Lazy restore failed")
lazy.install({ wait = true, show = false })
assert(not require("lazy.manage.checker").has_errors(), "Lazy install failed")
