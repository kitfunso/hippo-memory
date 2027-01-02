from crewai_tools import MCPServerAdapter
from mcp import StdioServerParameters

server = StdioServerParameters(command="hippo", args=["mcp"])

with MCPServerAdapter(server) as tools:
    print(tools["hippo_remember"].run(text="Cedar builds with make"))
    print(tools["hippo_recall"].run(query="what does Cedar build with"))
