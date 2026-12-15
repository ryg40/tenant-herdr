-- Use the same plugin set in all spaces. Herdr owns sessions and the opening view.
return function(root, features)
  local chrome = features.chrome ~= false
  local explorer = not chrome and features.tree == false
  local keys = {}
  if not explorer then
    keys = { { "<leader>e", false }, { "<leader>E", false }, { "<leader>fe", false }, { "<leader>fE", false } }
  end
  if chrome then
    vim.list_extend(keys, { { "<leader>n", false }, { "<leader>un", false } })
  end

  return {
    { "LazyVim/LazyVim", import = "lazyvim.plugins", opts = { news = { lazyvim = false } } },
    { dir = root, name = "tenant_editor", lazy = false },
    { "folke/persistence.nvim", enabled = false },
    { "folke/noice.nvim", enabled = not chrome },
    { "akinsho/bufferline.nvim", enabled = not chrome },
    { "nvim-lualine/lualine.nvim", enabled = not chrome },
    {
      "folke/snacks.nvim",
      keys = keys,
      opts = {
        dashboard = { enabled = false },
        explorer = { enabled = explorer },
        notifier = { enabled = not chrome },
        picker = { enabled = true },
      },
    },
    -- Use Neovim completion instead of downloading a native fuzzy matcher.
    { "saghen/blink.cmp", enabled = false },
    { "mason-org/mason.nvim", enabled = false },
    { "mason-org/mason-lspconfig.nvim", enabled = false },
    {
      "nvim-treesitter/nvim-treesitter",
      build = false,
      opts = function(_, opts)
        -- LazyVim extends lists, so passing {} in a table would keep its downloads.
        opts.ensure_installed = {}
      end,
    },
  }
end
