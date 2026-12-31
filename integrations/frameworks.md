# Hippo + LangChain, LlamaIndex, CrewAI and Microsoft Agent Framework

Each framework has its own MCP client, and that client can start `hippo mcp` and call hippo's tools. You need no adapter. Each example below saves one note and recalls it, with no model and no API key.

Tested on Linux on 31 December 2026 with the versions below.

---

## Install

You need Node.js 22.16 or later and Python 3.11, 3.12 or 3.13.

```bash
npm install -g hippo-memory@3.46.0
```

Give each framework its own Python environment, because they need different versions of the `mcp` package:

```bash
python -m venv .venv
. .venv/bin/activate
```

Each example saves a made-up note in a real store. Run it in a test folder first, after `hippo init --no-hooks --no-schedule --no-learn --no-embeddings`, or the note goes to your [global store](#where-the-notes-live).

---

## LangChain

```bash
pip install "langchain[mcp]==1.7.1" "fastmcp==4.2.12"
```

[`examples/langchain_memory.py`](examples/langchain_memory.py):

```python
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
```

For an agent, build `create_agent(model, list(tools.values()))` (from `langchain.agents`) inside the `async with` block and run it with `await agent.ainvoke(...)`. The tools do not work with plain `invoke`.

`langchain.mcp` is in beta and warns you once when you import it. The older [`langchain-mcp-adapters`](https://github.com/langchain-ai/langchain-mcp-adapters) package says it is no longer actively maintained.

---

## LlamaIndex

```bash
pip install "llama-index-core==0.14.26" "llama-index-tools-mcp==0.7.0"
```

[`examples/llamaindex_memory.py`](examples/llamaindex_memory.py):

```python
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
```

For an agent, pass the tools to `FunctionAgent(llm=llm, tools=list(tools.values()))`, from `llama_index.core.agent.workflow`.

---

## CrewAI

```bash
pip install "crewai==1.15.56" "crewai-tools[mcp]==1.15.56"
```

[`examples/crewai_memory.py`](examples/crewai_memory.py):

```python
from crewai_tools import MCPServerAdapter
from mcp import StdioServerParameters

server = StdioServerParameters(command="hippo", args=["mcp"])

with MCPServerAdapter(server) as tools:
    print(tools["hippo_remember"].run(text="Cedar builds with make"))
    print(tools["hippo_recall"].run(query="what does Cedar build with"))
```

For an agent, build `Agent(..., tools=tools)` and run it inside the `with` block. An agent can also start hippo itself, with `mcps=[MCPServerStdio(command="hippo", args=["mcp"])]` and `from crewai.mcp import MCPServerStdio`.

---

## Microsoft Agent Framework

```bash
pip install "agent-framework-core==1.29.0" "mcp==2.4.1" "tenacity==9.2.1"
```

[`examples/agent_framework_memory.py`](examples/agent_framework_memory.py):

```python
import asyncio

from agent_framework import MCPStdioTool


async def main() -> None:
    async with MCPStdioTool(name="hippo", command="hippo", args=["mcp"]) as hippo:
        saved = await hippo.call_tool("hippo_remember", text="Rowan keeps its API docs in docs/api")
        found = await hippo.call_tool("hippo_recall", query="where are the Rowan API docs")
    print(saved[0].text, found[0].text, sep="\n")


asyncio.run(main())
```

For an agent, build `Agent(client=client, tools=hippo)` (from `agent_framework`) inside the `async with` block and run it with `await agent.run(...)`.

If you still use AutoGen: Microsoft archived it in November 2026 and names Agent Framework as [its successor](https://learn.microsoft.com/en-us/agent-framework/migration-guide/from-autogen/), but `mcp_server_tools` in `autogen-ext[mcp]==0.7.5` still works with `hippo mcp` as long as you pin `mcp==1.30.0`.

---

## Where the notes live

`hippo mcp` picks its store from the folder it starts in. That is the folder you run your script from.

- It looks there, and then in each folder above, for a `.hippo/` folder.
- If it finds none, it uses the global store, `~/.hippo/`, and creates it on the first run. All your scripts with no project store share it, so one project can recall another's notes.

### Give each project its own

Run this once in the project folder:

```bash
hippo init --no-hooks --no-schedule --no-learn
```

Scripts that start in that folder, or below it, now save to its `.hippo/`, and `hippo_recall` reads only that store. If a folder above already has a `.hippo/`, `hippo init` stops and changes nothing: make an empty `.hippo` folder here first, then run it again. The flags leave out the coding-agent hooks, the daily run, and the import of git history and of your agents' notes. With a global npm install, `hippo init` also installs a local embedder so recall can match by meaning: about 480 MB, and an 87 MB model on first use. Add `--no-embeddings` to skip it.

To run a script from somewhere else, set `cwd` to the project folder: in the LangChain server entry (next to `args`), in CrewAI's `StdioServerParameters`, or in Agent Framework's `MCPStdioTool`. LlamaIndex's `BasicMCPClient` and CrewAI's `MCPServerStdio` have no `cwd`, so start those scripts in the project folder.

### Move the global store

These clients pass `hippo mcp` only a few of your environment variables, such as `HOME` and `PATH`. To move the global store, set `HIPPO_HOME` in the server's `env`, not only in your shell. A project's `.hippo/` still wins over it.
