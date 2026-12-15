-- Startup only reads an existing setup. Never bootstrap from a space.
local M = {}

function M.start(root, features)
  assert(vim.env.NVIM_APPNAME == "tenant-herdr-nvim" and vim.fn.has("nvim-0.12") == 1)
  local lazy = vim.fn.stdpath("data") .. "/lazy/"
  local lockfile = vim.fn.stdpath("config") .. "/lazy-lock.json"
  local lock = vim.fn.readfile(lockfile)
  assert(vim.deep_equal(lock, vim.fn.readfile(root .. "/lazy-lock.json")))
  for name in pairs(vim.json.decode(table.concat(lock, "\n"))) do
    assert(vim.fn.isdirectory(lazy .. name .. "/lua") == 1)
  end

  -- lazy.nvim catches broken imports itself and can leave a half-loaded UI.
  -- Check its startup files before giving it control of the plugin loader.
  local files = vim.json.decode(vim.fn.readfile(vim.fn.stdpath("config") .. "/startup.json")[1])
  for path, digest in pairs(files) do
    local file = assert(io.open(lazy .. path, "rb"))
    local contents = file:read("*a")
    file:close()
    assert(vim.fn.sha256(contents) == digest)
  end

  vim.opt.runtimepath:prepend(lazy .. "lazy.nvim")
  require("lazy").setup({
    spec = require("plugins")(root, features),
    lockfile = lockfile,
    install = { missing = false },
    checker = { enabled = false },
    local_spec = false,
    pkg = { enabled = false },
    rocks = { enabled = false },
    change_detection = { enabled = false },
  })
  assert(require("lazyvim.config").did_init)
  M.active = true
end

return M
