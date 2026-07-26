# Web Operator Agent

An intelligent agent that executes web page operations through natural language Skill definitions.

## Current Version: v0.7.1

### What's New in v0.7.1
- ✅ CLI integration for Skill execution
- ✅ Interactive Skill selection
- ✅ Complete execution result display with history tracking

### What v0.7.0 + v0.7.1 Delivers
- Skill system foundation (YAML-based task definitions)
- Dynamic decision loop (sense → decide → execute → check)
- Element location strategy (hint matching + semantic search)
- Web operation tools (navigate_to, fill_field, click_element)
- CLI entry point for executing Skills

## Quick Start

### Prerequisites

1. **Node.js** (v18+)
2. **LLM API Key** (OpenAI-compatible)
3. **agent-browser** (Playwright-based automation backend)

### Setup

1. Install dependencies:
```bash
npm install
```

2. Configure environment variables in `.env`:
```env
LLM_API_KEY=your-api-key-here
LLM_BASE_URL=https://api.openai.com/v1
LLM_MODEL=gpt-4
```

3. Install agent-browser globally:
```bash
npm install -g @automatalabs/agent-browser
```

### Usage

#### Step 1: Start agent-browser

In a separate terminal:
```bash
npx agent-browser
```

This starts the browser automation backend that the agent uses to control web pages.

#### Step 2: Create a Skill

Create a YAML file in `skills/` directory. Example `skills/my_task.yaml`:

```yaml
name: my_task
goal: Fill in the product form and submit it
page_hints:
  url_pattern: https://example.com/products/*
  key_elements:
    - description: price input
      hint: role=textbox, text contains 'price'
    - description: submit button
      hint: role=button, text contains 'Submit'
constraints:
  require_confirmation:
    - click_submit
  forbidden_actions: []
```

**Skill Definition Fields:**
- `name`: Skill identifier (must match filename)
- `goal`: Natural language objective (NOT step-by-step instructions)
- `page_hints.url_pattern`: URL pattern (supports `*` wildcard)
- `page_hints.key_elements`: Optional element hints for faster location
- `constraints`: Optional confirmation requirements and forbidden actions

#### Step 3: Execute the Skill

```bash
npm start
```

The CLI will:
1. List available Skills from `skills/` directory
2. Prompt you to select one
3. Execute the Skill using the dynamic decision loop
4. Display execution results and history

### Example Session

```
======================================================================
Web Operator Agent - Skill Executor (v0.7.1)
======================================================================

📋 Loading configuration...
   ✓ Configuration loaded

🌐 Checking browser automation...
   ⚠️  Note: This version requires agent-browser to be running
   Start it with: npx agent-browser

🤖 Setting up LLM client...
   ✓ LLM client ready (gpt-4)

🔧 Registering tools...
   ✓ 3 tools registered: navigate_to, fill_field, click_element

📄 Available Skills:
   1. test_form
   2. my_task

Select a Skill to execute (enter number or name): 1

======================================================================
Executing Skill: test_form
======================================================================

📖 Loading Skill definition...
   ✓ Skill loaded
   Name: test_form
   Goal: Fill in the product form and submit it
   URL Pattern: https://example.com/products/*
   Key Elements: 2

🚀 Executing Skill...
   (This may take a while depending on the task complexity)

======================================================================
Execution Result
======================================================================

Status: ✅ SUCCESS
Reason: goal_achieved
Rounds: 3
History entries: 3

Execution History:
----------------------------------------------------------------------
1. Round 1 (10:30:45 AM)
   URL: https://example.com/products/new
   Action: fill_field
   Args: {
     "element_description": "price input",
     "value": "99.99"
   }
   Result: ✅ Success

2. Round 2 (10:30:48 AM)
   URL: https://example.com/products/new
   Action: fill_field
   Args: {
     "element_description": "name input",
     "value": "Test Product"
   }
   Result: ✅ Success

3. Round 3 (10:30:51 AM)
   URL: https://example.com/products/new
   Action: click_element
   Args: {
     "element_description": "submit button"
   }
   Result: ✅ Success

======================================================================
✅ Skill execution completed successfully
======================================================================
```

## Architecture

### Core Components

- **Skill System** (`src/skill/`)
  - `loader.ts`: Load and validate Skill definitions from YAML
  - `executor.ts`: Dynamic decision loop engine
  - `locator.ts`: Element location strategy (hint + semantic search)
  - `schema.ts`: Zod-based validation

- **Tools** (`src/tools/`)
  - `navigate.ts`: Navigate to URLs
  - `fillField.ts`: Fill form fields
  - `clickElement.ts`: Click elements
  - `registry.ts`: Tool registration and management

- **LLM Integration** (`src/llm/`)
  - `client.ts`: LLM client with retry logic
  - Supports OpenAI-compatible APIs

- **Browser Integration** (`src/platform/`)
  - `browserExec.ts`: Browser command execution
  - Interfaces with agent-browser via MCP

### Design Principles

1. **Fail-fast**: Errors terminate immediately with clear reasons
2. **LLM does brain, not hands**: LLM decides high-level actions, deterministic code executes them
3. **Goal-driven, not scripted**: Agent adapts to page changes dynamically
4. **Kernel untouched**: New Skill system doesn't modify existing agent loop
5. **Tool contracts hide details**: Schemas expose semantic parameters only

## Documentation

- **Implementation Plan**: `doc/arch&plan/v0.7.0_implementation_plan.md`
- **Acceptance Report**: `doc/arch&plan/v0.7.0_acceptance_report.md`
- **Version Roadmap**: `doc/specs/road_maps/web_operator_foundation_roadmap_from_v0.7.0.md`
- **Architecture**: `CLAUDE.md`

## Testing

Run the test suite:
```bash
npm test
```

Run type checking:
```bash
npm run typecheck
```

Current test status: 221 tests, 195 pass (22 pre-existing failures unrelated to v0.7.0/v0.7.1)

## Troubleshooting

### "Application is being refactored" message
If you see this after updating, you're on an old version. Pull the latest:
```bash
git pull origin main
```

### "Cannot read skills directory"
Create a `skills/` directory with at least one `.yaml` Skill definition.

### "Configuration error: LLM_API_KEY"
Set `LLM_API_KEY` in your `.env` file.

### "Current page URL does not match skill pattern"
The Skill's `url_pattern` doesn't match the current browser page. Either:
1. Navigate to the correct page first using agent-browser
2. Update the Skill's `url_pattern` to match

### "Failed to capture page snapshot"
Ensure `agent-browser` is running in a separate terminal.

## Version History

- **v0.7.2**: Visible browser sessions and exception handoff
- **v0.7.1**: Conversation-first CLI integration
- **v0.7.0**: Skill system foundation
- **v0.6.0**: Browser execution mechanism
- See `doc/specs/road_maps/web_operator_foundation_roadmap_from_v0.7.0.md` for the active roadmap

## Next Steps

- **v0.8.0**: Interactive Skill builder (create Skills through conversation)
- **v0.9.0**: Task Workspace and governed input collaboration (sources, proposals, value decisions, independently gated web actions, and verification)
- **v1.0.0**: Production hardening of the governed web-operation runtime

## License

[Your License Here]

## Contributing

This is a research/prototype project. Contributions welcome!
