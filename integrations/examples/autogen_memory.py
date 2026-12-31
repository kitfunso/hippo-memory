import asyncio

from autogen_core import CancellationToken
from autogen_ext.tools.mcp import StdioServerParams, mcp_server_tools


async def main() -> None:
    # AutoGen gives up after 5 seconds unless told otherwise; a first call can take longer.
    server = StdioServerParams(command="hippo", args=["mcp"], read_timeout_seconds=60)
    tools = {tool.name: tool for tool in await mcp_server_tools(server)}
    calls = {
        "hippo_remember": {"text": "Rowan keeps its API docs in docs/api"},
        "hippo_recall": {"query": "where are the Rowan API docs"},
    }
    for name, arguments in calls.items():
        reply = await tools[name].run_json(arguments, CancellationToken())
        print(reply[0].text)


asyncio.run(main())
