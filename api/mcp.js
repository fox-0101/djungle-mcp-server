import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { Client as NotionClient } from "@notionhq/client";

// --- Configuration ---
const NOTION_TOKEN = process.env.NOTION_TOKEN;

// Notion Database IDs (Djungle Agent OS)
const AGENTS_DB = "df251dea-6123-4125-a7f9-2ab5de80a727";
const SESSION_LOGS_DB = "6d34461f-e468-4bf3-a375-1d88131119d5";
const MEMORY_LOGS_DB = "c288befc-7423-4d35-8c04-1490e69e1390";

// --- Notion Client ---
const notion = new NotionClient({ auth: NOTION_TOKEN });

// --- Helpers ---
function blocksToText(blocks) {
  return blocks
    .map((block) => {
      const type = block.type;
      const content = block[type];
      if (!content) return "";
      if (content.rich_text) {
        const text = content.rich_text.map((t) => t.plain_text).join("");
        if (type === "heading_1") return `# ${text}`;
        if (type === "heading_2") return `## ${text}`;
        if (type === "heading_3") return `### ${text}`;
        if (type === "bulleted_list_item") return `- ${text}`;
        if (type === "numbered_list_item") return `- ${text}`;
        return text;
      }
      if (type === "divider") return "---";
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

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

async function searchAgents(query) {
  const response = await notion.databases.query({
    database_id: AGENTS_DB,
    filter: query
      ? { property: "Name", rich_text: { contains: query } }
      : undefined,
  });
  return response.results;
}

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

// --- Create MCP Server with tools ---
function createMcpServer() {
  const server = new McpServer({
    name: "djungle-agent-os",
    version: "0.1.0",
  });

  server.tool(
    "list_agents",
    "List all available AI agents in the Djungle Agent OS.",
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
        return { content: [{ type: "text", text: text || "No agents found." }] };
      } catch (error) {
        return {
          content: [{ type: "text", text: `Error: ${error.message}` }],
          isError: true,
        };
      }
    }
  );

  server.tool(
    "invoke_agent",
    "Invoke a Djungle AI agent by name. Returns the complete system prompt. Adopt this persona completely.",
    {
      agent_name: {
        type: "string",
        description: "Agent name (e.g., 'Lora', 'Dean', 'Focus')",
      },
    },
    async ({ agent_name }) => {
      try {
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
        const systemPrompt = await fetchPageContent(agent.id);

        // Update Last Invoked (non-blocking)
        notion.pages
          .update({
            page_id: agent.id,
            properties: {
              "Last Invoked": {
                date: { start: new Date().toISOString().split("T")[0] },
              },
            },
          })
          .catch(() => {});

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
          content: [{ type: "text", text: `Error: ${error.message}` }],
          isError: true,
        };
      }
    }
  );

  server.tool(
    "create_session_log",
    "Save a session log after a work session with an agent.",
    {
      agent_name: {
        type: "string",
        description: "Agent name",
      },
      title: {
        type: "string",
        description: "Brief session summary",
      },
      performance: {
        type: "string",
        description: "Rating: Excellent, Good, Adequate, Needs Improvement",
      },
      evolution_needed: {
        type: "boolean",
        description: "Whether evolution signals were detected",
      },
      summary: {
        type: "string",
        description: "Full session summary in markdown",
      },
    },
    async ({ agent_name, title, performance, evolution_needed, summary }) => {
      try {
        const agents = await searchAgents(agent_name);
        const agentPageId = agents.length > 0 ? agents[0].id : null;

        const properties = {
          Title: { title: [{ text: { content: title } }] },
          "Session Date": {
            date: { start: new Date().toISOString().split("T")[0] },
          },
          Performance: { select: { name: performance } },
          "Evolution Needed": { checkbox: evolution_needed },
          Status: { select: { name: "Logged" } },
        };
        if (agentPageId) {
          properties["Agent"] = { relation: [{ id: agentPageId }] };
        }

        const page = await notion.pages.create({
          parent: { database_id: SESSION_LOGS_DB },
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
              text: `Session log created: "${title}"\nPerformance: ${performance}\nNotion: https://notion.so/${page.id.replace(/-/g, "")}`,
            },
          ],
        };
      } catch (error) {
        return {
          content: [{ type: "text", text: `Error: ${error.message}` }],
          isError: true,
        };
      }
    }
  );

  server.tool(
    "create_memory_log",
    "Create a memory log entry for high-impact learnings, decisions, or feedback.",
    {
      agent_name: {
        type: "string",
        description: "Agent name",
      },
      title: {
        type: "string",
        description: "Concise description",
      },
      memory_type: {
        type: "string",
        description:
          "Type: Learning, Decision, Feedback, Error, Preference, Context Update",
      },
      impact: {
        type: "string",
        description: "Impact: High or Medium",
      },
      content: {
        type: "string",
        description: "Full context",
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
          properties["Agent"] = { relation: [{ id: agentPageId }] };
        }

        const page = await notion.pages.create({
          parent: { database_id: MEMORY_LOGS_DB },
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
              text: `Memory log created: "${title}" (${memory_type}, ${impact})`,
            },
          ],
        };
      } catch (error) {
        return {
          content: [{ type: "text", text: `Error: ${error.message}` }],
          isError: true,
        };
      }
    }
  );

  return server;
}

// --- Vercel API Handler ---
export default async function handler(req, res) {
  // CORS
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS, DELETE");
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, Authorization, mcp-session-id"
  );
  res.setHeader("Access-Control-Expose-Headers", "mcp-session-id");

  if (req.method === "OPTIONS") {
    res.status(204).end();
    return;
  }

  const server = createMcpServer();
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
  });

  await server.connect(transport);
  await transport.handleRequest(req, res);
}
