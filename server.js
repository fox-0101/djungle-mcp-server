import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { Client as NotionClient } from "@notionhq/client";
import { createServer } from "http";

// --- Configuration ---
const NOTION_TOKEN = process.env.NOTION_TOKEN;
const API_KEYS = (process.env.API_KEYS || "").split(",").filter(Boolean);
const PORT = process.env.PORT || 3000;

// Notion Database IDs (Djungle Agent OS)
const AGENTS_COLLECTION = "df251dea-6123-4125-a7f9-2ab5de80a727";
const SESSION_LOGS_COLLECTION = "6d34461f-e468-4bf3-a375-1d88131119d5";
const MEMORY_LOGS_COLLECTION = "c288befc-7423-4d35-8c04-1490e69e1390";

// --- Notion Client ---
const notion = new NotionClient({ auth: NOTION_TOKEN });

// --- Helper: Extract plain text from Notion blocks ---
function blocksToText(blocks) {
  return blocks
    .map((block) => {
      const type = block.type;
      const content = block[type];
      if (!content) return "";

      // Handle rich text blocks
      if (content.rich_text) {
        const text = content.rich_text.map((t) => t.plain_text).join("");
        if (type === "heading_1") return `# ${text}`;
        if (type === "heading_2") return `## ${text}`;
        if (type === "heading_3") return `### ${text}`;
        if (type === "bulleted_list_item") return `- ${text}`;
        if (type === "numbered_list_item") return `- ${text}`;
        return text;
      }

      // Handle dividers
      if (type === "divider") return "---";

      return "";
    })
    .filter(Boolean)
    .join("\n");
}

// --- Helper: Fetch full page content from Notion ---
async function fetchPageContent(pageId) {
  const blocks = [];
  let cursor;

  do {
    const response = await notion.blocks.children.list({
      block_id: pageId,
      start_cursor: cursor,
      page_size: 100,
    });
    blocks.push(...response.results);
    cursor = response.has_more ? response.next_cursor : undefined;
  } while (cursor);

  return blocksToText(blocks);
}

// --- Helper: Search agents in Notion ---
async function searchAgents(query) {
  const response = await notion.databases.query({
    database_id: AGENTS_COLLECTION,
    filter: query
      ? {
          property: "Name",
          rich_text: { contains: query },
        }
      : undefined,
  });
  return response.results;
}

// --- Helper: Format agent properties ---
function formatAgent(page) {
  const props = page.properties;
  return {
    id: props["Agent ID"]?.unique_id?.prefix
      ? `${props["Agent ID"].unique_id.prefix}-${props["Agent ID"].unique_id.number}`
      : "N/A",
    name: props["Name"]?.title?.[0]?.plain_text || "Unknown",
    role: props["Role"]?.rich_text?.[0]?.plain_text || "",
    status: props["Status"]?.select?.name || "Unknown",
    domain: props["Domain"]?.multi_select?.map((d) => d.name) || [],
    pageId: page.id,
  };
}

// --- Auth middleware ---
function authenticate(req) {
  // If no API keys configured, allow all (dev mode)
  if (API_KEYS.length === 0) return true;

  const authHeader = req.headers["authorization"];
  if (!authHeader) return false;

  const token = authHeader.replace("Bearer ", "");
  return API_KEYS.includes(token);
}

// --- Create MCP Server ---
function createMcpServer() {
  const server = new McpServer({
    name: "djungle-agent-os",
    version: "0.1.0",
  });

  // Tool: List available agents
  server.tool(
    "list_agents",
    "List all available AI agents in the Djungle Agent OS. Returns name, role, status, and domain for each agent.",
    {},
    async () => {
      try {
        const agents = await searchAgents(null);
        const formatted = agents.map(formatAgent);

        const text = formatted
          .map(
            (a) =>
              `**${a.name}** (${a.id}) — ${a.role}\nStatus: ${a.status} | Domain: ${a.domain.join(", ")}`
          )
          .join("\n\n");

        return {
          content: [{ type: "text", text: text || "No agents found." }],
        };
      } catch (error) {
        return {
          content: [{ type: "text", text: `Error listing agents: ${error.message}` }],
          isError: true,
        };
      }
    }
  );

  // Tool: Invoke an agent (fetch its system prompt)
  server.tool(
    "invoke_agent",
    "Invoke a Djungle AI agent by name. Returns the agent's complete system prompt including identity, tone, domain knowledge, constraints, output formats, and guardrails. Once received, adopt this persona completely.",
    {
      agent_name: {
        type: "string",
        description: "The name of the agent to invoke (e.g., 'Lora', 'Dean', 'Focus')",
      },
    },
    async ({ agent_name }) => {
      try {
        // Search for the agent
        const agents = await searchAgents(agent_name);
        if (agents.length === 0) {
          return {
            content: [
              {
                type: "text",
                text: `Agent "${agent_name}" not found. Use list_agents to see available agents.`,
              },
            ],
            isError: true,
          };
        }

        const agent = agents[0];
        const info = formatAgent(agent);

        // Fetch the full page content (system prompt)
        const systemPrompt = await fetchPageContent(agent.id);

        // Update Last Invoked date
        try {
          await notion.pages.update({
            page_id: agent.id,
            properties: {
              "Last Invoked": {
                date: { start: new Date().toISOString().split("T")[0] },
              },
            },
          });
        } catch (e) {
          // Non-blocking — don't fail if metadata update fails
        }

        return {
          content: [
            {
              type: "text",
              text: `# Agent: ${info.name} (${info.id})\n**Role:** ${info.role}\n**Status:** ${info.status}\n**Domain:** ${info.domain.join(", ")}\n\n---\n\n${systemPrompt}\n\n---\n\n**INSTRUCTIONS:** You are now ${info.name}. Adopt this identity completely — tone, constraints, output formats, guardrails. Stay in character for the rest of the conversation. Confirm activation in the agent's voice.`,
            },
          ],
        };
      } catch (error) {
        return {
          content: [{ type: "text", text: `Error invoking agent: ${error.message}` }],
          isError: true,
        };
      }
    }
  );

  // Tool: Create a session log (writeback)
  server.tool(
    "create_session_log",
    "Save a session log to the Djungle Agent OS on Notion. Use this after a work session with an agent to record learnings, decisions, performance, and evolution signals.",
    {
      agent_name: {
        type: "string",
        description: "Name of the agent this session was with",
      },
      title: {
        type: "string",
        description: "Brief session summary, e.g. 'Lora — Analisi pricing prodotto'",
      },
      performance: {
        type: "string",
        description: "Performance rating: Excellent, Good, Adequate, or Needs Improvement",
      },
      evolution_needed: {
        type: "boolean",
        description: "Whether evolution signals were detected",
      },
      summary: {
        type: "string",
        description: "Full session summary in markdown (learnings, decisions, feedback, evolution signals, project status)",
      },
    },
    async ({ agent_name, title, performance, evolution_needed, summary }) => {
      try {
        // Find the agent to get its page ID for the relation
        const agents = await searchAgents(agent_name);
        const agentPageId = agents.length > 0 ? agents[0].id : null;

        // Create Session Log page
        const properties = {
          Title: { title: [{ text: { content: title } }] },
          "Session Date": {
            date: { start: new Date().toISOString().split("T")[0] },
          },
          Performance: { select: { name: performance } },
          "Evolution Needed": { checkbox: evolution_needed },
          Status: { select: { name: "Logged" } },
        };

        // Add agent relation if found
        if (agentPageId) {
          properties["Agent"] = {
            relation: [{ id: agentPageId }],
          };
        }

        const page = await notion.pages.create({
          parent: { database_id: SESSION_LOGS_COLLECTION },
          properties,
          children: [
            {
              object: "block",
              type: "paragraph",
              paragraph: {
                rich_text: [{ type: "text", text: { content: summary } }],
              },
            },
          ],
        });

        return {
          content: [
            {
              type: "text",
              text: `Session log created: "${title}"\nPerformance: ${performance}\nEvolution needed: ${evolution_needed ? "Yes" : "No"}\nNotion URL: https://notion.so/${page.id.replace(/-/g, "")}`,
            },
          ],
        };
      } catch (error) {
        return {
          content: [{ type: "text", text: `Error creating session log: ${error.message}` }],
          isError: true,
        };
      }
    }
  );

  // Tool: Create a memory log entry
  server.tool(
    "create_memory_log",
    "Create a memory log entry in the Djungle Agent OS. Use for high-impact learnings, decisions, or feedback that should persist across sessions.",
    {
      agent_name: {
        type: "string",
        description: "Name of the agent this memory is for",
      },
      title: {
        type: "string",
        description: "Concise description of the learning/decision/feedback",
      },
      memory_type: {
        type: "string",
        description: "Type: Learning, Decision, Feedback, Error, Preference, or Context Update",
      },
      impact: {
        type: "string",
        description: "Impact level: High or Medium",
      },
      content: {
        type: "string",
        description: "Full context — enough to understand why this matters without the original session",
      },
    },
    async ({ agent_name, title, memory_type, impact, content }) => {
      try {
        const agents = await searchAgents(agent_name);
        const agentPageId = agents.length > 0 ? agents[0].id : null;

        const properties = {
          Title: { title: [{ text: { content: title } }] },
          Type: { select: { name: memory_type } },
          Impact: { select: { name: impact } },
          "Session Date": {
            date: { start: new Date().toISOString().split("T")[0] },
          },
          Applied: { checkbox: false },
        };

        if (agentPageId) {
          properties["Agent"] = {
            relation: [{ id: agentPageId }],
          };
        }

        const page = await notion.pages.create({
          parent: { database_id: MEMORY_LOGS_COLLECTION },
          properties,
          children: [
            {
              object: "block",
              type: "paragraph",
              paragraph: {
                rich_text: [{ type: "text", text: { content: content } }],
              },
            },
          ],
        });

        return {
          content: [
            {
              type: "text",
              text: `Memory log created: "${title}" (${memory_type}, ${impact})\nNotion URL: https://notion.so/${page.id.replace(/-/g, "")}`,
            },
          ],
        };
      } catch (error) {
        return {
          content: [{ type: "text", text: `Error creating memory log: ${error.message}` }],
          isError: true,
        };
      }
    }
  );

  return server;
}

// --- HTTP Server with Streamable HTTP Transport ---
const httpServer = createServer(async (req, res) => {
  // CORS headers
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS, DELETE");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, mcp-session-id");
  res.setHeader("Access-Control-Expose-Headers", "mcp-session-id");

  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }

  // Auth check
  if (!authenticate(req)) {
    res.writeHead(401, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Unauthorized. Provide a valid Bearer token." }));
    return;
  }

  // Health check
  if (req.url === "/health" && req.method === "GET") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ status: "ok", server: "djungle-agent-os", version: "0.1.0" }));
    return;
  }

  // MCP endpoint
  if (req.url === "/mcp" || req.url === "/") {
    const server = createMcpServer();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });

    await server.connect(transport);
    await transport.handleRequest(req, res);
    return;
  }

  res.writeHead(404, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ error: "Not found" }));
});

httpServer.listen(PORT, () => {
  console.log(`Djungle Agent OS MCP Server running on port ${PORT}`);
  console.log(`MCP endpoint: http://localhost:${PORT}/mcp`);
  console.log(`Health check: http://localhost:${PORT}/health`);
  console.log(`Auth: ${API_KEYS.length > 0 ? "enabled" : "disabled (dev mode)"}`);
});
