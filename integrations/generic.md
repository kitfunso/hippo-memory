# Hippo: Generic Agent Integration

Instructions any AI agent can follow to use Hippo memory.

Copy these into your system prompt, agent instructions, or tool configuration.

---

## System prompt / agent instructions block

```
## Memory System

You have access to a memory system called Hippo. It stores information between
sessions, in one store your other coding agents read too. Unused memories fade,
each recall keeps one longer, and errors last twice as long.

Memory is stored in .hippo/ in the current working directory: a SQLite database
with markdown mirrors you can read.

### How to use it

**Recall before working:**
Run this at the start of any task:
  hippo recall "<describe the task in plain language>" --budget 3000

Read the output. These are things the project has learned. Use them.

**Store what you learn:**
When you discover something non-obvious:
  hippo remember "<the lesson>"

When you hit an error or failure:
  hippo remember "<what failed and why>" --error

For permanent facts that should never decay:
  hippo remember "<fact>" --pin

**Give outcome feedback:**
After completing work, run one of:
  hippo outcome --good    (recalled memories were useful)
  hippo outcome --bad     (recalled memories were irrelevant)

This is how the system learns what to keep.

**Run consolidation periodically:**
  hippo sleep

This moves faded memories to a dormant store (deleted after 180 days unless
restored) and merges related episodes into one memory. Run it at end of session or via cron.

### What NOT to do

- Do not store everything. Only store things that aren't obvious or that you'd
  want to know at the start of the next session.
- Do not recall without providing a specific query. Generic recalls return noise.
- Do not skip outcome feedback. Without it, the signal loop doesn't work.

### Memory health check

  hippo status

Shows total memories, average strength, at-risk entries, and last consolidation run.
```

---

## Tool definitions (JSON format)

For agents that accept structured tool definitions, pass each placeholder as one argument. For example, `REST API` is one pattern for `hippo invalidate`. When an optional value is missing, omit the whole bracketed group, including its flag.

```json
[
  {
    "name": "memory_recall",
    "description": "Retrieve memories relevant to the current task. Returns top memories within the token budget, ranked by relevance × strength × recency. Call this at the start of any task.",
    "parameters": {
      "query": {
        "type": "string",
        "description": "Natural language description of the task or question"
      },
      "budget": {
        "type": "integer",
        "description": "Token budget, counted on the text form recall prints; the JSON carries extra fields (default: 3000)",
        "default": 3000
      }
    },
    "command": "hippo recall {query} --budget {budget} --json"
  },
  {
    "name": "memory_store",
    "description": "Store a new memory. Use after learning something non-obvious, discovering an error, or completing work. Keep to 1-2 sentences. Specific and concrete.",
    "parameters": {
      "text": {
        "type": "string",
        "description": "The memory to store"
      },
      "error": {
        "type": "boolean",
        "description": "True if this memory is about a failure or error (doubles half-life)",
        "default": false
      },
      "pin": {
        "type": "boolean",
        "description": "True if this memory should never decay",
        "default": false
      },
      "tag": {
        "type": "string",
        "description": "Optional tag for categorization"
      }
    },
    "command": "hippo remember {text} [--error] [--pin] [--tag {tag}]"
  },
  {
    "name": "memory_outcome",
    "description": "Report whether recalled memories were helpful. Call after completing a task. Strengthens helpful memories, weakens irrelevant ones.",
    "parameters": {
      "good": {
        "type": "boolean",
        "description": "True if recalled memories were useful, false if they were not"
      }
    },
    "command": "hippo outcome --good | --bad"
  },
  {
    "name": "memory_consolidate",
    "description": "Run the consolidation pass. Decays weak memories, merges related episodes into one memory, moves faded memories to a dormant store (deleted after 180 days unless restored). Run at end of session.",
    "parameters": {},
    "command": "hippo sleep"
  },
  {
    "name": "memory_status",
    "description": "Check memory health. Returns counts, average strength, at-risk memories, and last consolidation time.",
    "parameters": {},
    "command": "hippo status"
  },
  {
    "name": "memory_invalidate",
    "description": "Actively weaken memories matching an old pattern. Use after migrations or breaking changes.",
    "parameters": {
      "pattern": {
        "type": "string",
        "description": "The old pattern to invalidate (e.g. 'REST API', 'webpack')"
      },
      "reason": {
        "type": "string",
        "description": "What replaced it (optional)"
      }
    },
    "command": "hippo invalidate \"{pattern}\" [--reason \"{reason}\"]"
  },
  {
    "name": "memory_decide",
    "description": "Record an architectural decision. It stays active until superseded or closed, however its memory decays.",
    "parameters": {
      "decision": {
        "type": "string",
        "description": "The decision made"
      },
      "context": {
        "type": "string",
        "description": "Why this decision was made (optional)"
      },
      "supersedes": {
        "type": "string",
        "description": "Memory ID (sem_...) of the decision this replaces, as hippo decide printed it (optional)"
      }
    },
    "command": "hippo decide {decision} [--context {context}] [--supersedes {supersedes}]"
  },
  {
    "name": "memory_export",
    "description": "Export all memories to a file. Supports JSON and markdown formats.",
    "parameters": {
      "file": {
        "type": "string",
        "description": "Output file path (optional, prints to stdout if omitted)"
      },
      "format": {
        "type": "string",
        "description": "Output format: json (default) or markdown",
        "default": "json"
      }
    },
    "command": "hippo export [file] [--format {format}]"
  }
]
```

---

## MCP server configuration

Hippo ships with a native MCP server. Add to your client config:

```json
{
  "mcpServers": {
    "hippo-memory": {
      "command": "hippo",
      "args": ["mcp"]
    }
  }
}
```

For LangChain, LlamaIndex, CrewAI and Microsoft Agent Framework, [`frameworks.md`](frameworks.md) has an example of each.

Exposes 13 tools: `hippo_recall`, `hippo_assemble`, `hippo_drill`, `hippo_remember`, `hippo_outcome`, `hippo_context`, `hippo_status`, `hippo_learn`, `hippo_conflicts`, `hippo_resolve`, `hippo_share`, `hippo_peers`, `hippo_predict_baserate`.

### A company's own server

[`company-server.json`](company-server.json) is an example `server.json`, the file that describes an MCP server, for a company that runs its own `hippo serve`. Put your own domain in `name` and in `url`. The address ends in `/mcp`. Each person sends their own key, the plaintext one that `hippo auth create` prints on the server. On a store with `sharedStore` on, each person also sends `X-Hippo-Project`, with one value for each project. The README says what a project's name is and how a client writes it in the header.

The example fits the MCP Registry's public schema of 2025-12-11. A test sends its headers to a local `hippo serve` at its path, and gets the memory tools. Nobody has tried it with a registry.

---

## Decay model reference

Agents that want to understand what they're working with:

- Default half-life: 365 days (`defaultHalfLifeDays` in `.hippo/config.json`)
- Each retrieval: +2 days to half-life
- Error tag (`--error`): 2x base half-life
- Outcomes (`hippo outcome --good` / `--bad`): scale the effective half-life between 0.5x and 1.5x by the balance of good and bad marks, and each net bad mark halves strength, at most three times
- Pin: no decay
- Decision (`hippo decide`) and the other objects: the default half-life (on a store made before 1.52.7, 90 days until its first `hippo sleep` on 1.52.7 or later)
- Recall boost: 1.2x for decisions, up to 1.3x for path-matching memories
- Consolidation moves memories below strength 0.05 to the dormant store, deleted after 180 days unless restored

Strength at any point: `base * (0.5 ^ (days_since_retrieval / half_life)) * retrieval_boost`

The formula favors memories that are used regularly and associated with significant outcomes.
