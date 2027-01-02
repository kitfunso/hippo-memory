import asyncio

from langchain.mcp import MCPAdapter

SERVERS = {"mcpServers": {"hippo": {"command": "hippo", "args": ["mcp"]}}}


async def main() -> None:
    async with MCPAdapter(SERVERS) as adapter:
        tools = {tool.name: tool for tool in await adapter.list_tools()}
        saved = await tools["hippo_remember"].ainvoke({"text": "Alder deploys from main"})
        found = await tools["hippo_recall"].ainvoke({"query": "where does Alder deploy from"})
    print(saved[0]["text"], found[0]["text"], sep="\n")


asyncio.run(main())
