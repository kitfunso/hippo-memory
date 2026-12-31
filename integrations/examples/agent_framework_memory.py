import asyncio

from agent_framework import MCPStdioTool


async def main() -> None:
    async with MCPStdioTool(name="hippo", command="hippo", args=["mcp"]) as hippo:
        saved = await hippo.call_tool("hippo_remember", text="Rowan keeps its API docs in docs/api")
        found = await hippo.call_tool("hippo_recall", query="where are the Rowan API docs")
    print(saved[0].text, found[0].text, sep="\n")


asyncio.run(main())
