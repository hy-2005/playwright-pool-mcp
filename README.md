# playwright-pool-mcp
基于 MCP 协议的动态浏览器池服务器，包装微软官方 Playwright MCP。每个 agent（subagent/会话）自动分配独立隔离的 Chrome  实例，支持并发爬虫、网页调研、自动化测试等场景。按需启动、空闲自动回收、绝不抢占活跃任务，零配置开箱即用。
