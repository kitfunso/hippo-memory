import asyncio

from llama_index.tools.mcp import BasicMCPClient, McpToolSpec


async def main() -> None:
    spec = McpToolSpec(client=BasicMCPClient("hippo", args=["mcp"]))
    tools = {tool.metadata.name: tool for tool in await spec.to_tool_list_async()}
    saved = await tools["hippo_remember"].acall(text="Birch tests use port 4100")
    found = await tools["hippo_recall"].acall(query="which port do Birch tests use")
    for reply in (saved, found):
        print(reply.raw_output.content[0].text)


asyncio.run(main())
