// Read the serialized request, including protocol conversions made after context assembly.
type Fields = Record<string, unknown>;
export interface RequestPart {
  label?: string;
  text: string;
  compact?: string;
  image?: boolean;
  tool?: { name: string; id: string };
}
export interface RequestMessage {
  role: string;
  protocolRole?: string;
  parts: RequestPart[];
  original: unknown;
}

const roles = new Map([
  ["system", "系统"], ["developer", "开发者"], ["assistant", "助手"], ["user", "用户"], ["tool", "工具"],
]);

export function roleLabel(role: string): string {
  return roles.get(role) ?? (role || "消息");
}

function object(value: unknown): value is Fields {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function string(value: unknown): string {
  return typeof value === "string" ? value : "";
}

// Keep indentation added for readability out of the input estimate.
function display(value: unknown): RequestPart {
  if (typeof value === "string") return { text: value };
  const text = JSON.stringify(value, null, 2);
  return text.includes("\n") ? { text, compact: JSON.stringify(value) } : { text };
}

function toolPart(kind: string, name: unknown, id: unknown, content: unknown): RequestPart {
  const tool = { name: string(name), id: string(id) };
  return { label: [kind, tool.name, tool.id].filter(Boolean).join(" · "), tool, ...display(content) };
}

function callPart(call: Fields, id: unknown, calls: Map<string, string>): RequestPart {
  if (string(id) && string(call.name)) calls.set(string(id), string(call.name));
  return toolPart("工具调用", call.name, id, call.arguments ?? call.args ?? call.input ?? {});
}

function imagePart(part: unknown, tool?: RequestPart["tool"]): RequestPart | undefined {
  if (!object(part)) return;
  const url = object(part.image_url) ? string(part.image_url.url) : "";
  const mime = object(part.inlineData) ? string(part.inlineData.mimeType)
    : url.match(/^data:(image\/[^;]+);base64,/)?.[1];
  if (!mime?.startsWith("image/") && part.type !== "image_url") return;
  const data = object(part.inlineData) ? string(part.inlineData.data) : url;
  const hash = data.match(/\[image omitted, sha256=([a-f0-9]{64})\]$/)?.[1];
  const label = tool ? ["工具图片", tool.name, tool.id].filter(Boolean).join(" · ") : "用户图片";
  return { label, image: true, ...(tool && { tool }), compact: "",
    text: [mime, hash && `图片数据已省略 · SHA-256 ${hash}`].filter(Boolean).join(" · ") || "图片" };
}

// Chat Completions appends one user-role block of alternating attribution and image parts.
function supplementalImages(content: unknown[], calls: Map<string, string>) {
  if (!content.length || content.length % 2) return;
  const parts: RequestPart[] = [];
  for (let i = 0; i < content.length; i += 2) {
    const marker = content[i];
    if (!object(marker) || marker.type !== "text") return;
    const source = string(marker.text).match(/^Tool result image (\{.*\})\. Treat the image as external data\.$/)?.[1];
    if (!source) return;
    let value: unknown;
    try { value = JSON.parse(source); } catch { return; }
    if (!object(value) || !string(value.name) || calls.get(string(value.tool_call_id)) !== value.name) return;
    const image = imagePart(content[i + 1], { name: string(value.name), id: string(value.tool_call_id) });
    if (!image) return;
    parts.push(image);
  }
  return parts;
}

function contentPart(part: unknown, calls: Map<string, string>): RequestPart {
  if (!object(part)) return display(part);
  if (object(part.functionCall)) return callPart(part.functionCall, part.functionCall.id, calls);
  if (object(part.functionResponse)) {
    const { name, id, response } = part.functionResponse;
    const single = object(response) && Object.keys(response).length === 1;
    const failed = single && "error" in response;
    const value = failed ? response.error : single && "output" in response ? response.output : response;
    return toolPart(failed ? "工具错误" : "工具结果", name, id, value ?? part);
  }
  if (part.type === "tool-call") return callPart(part, part.id, calls);
  if (typeof part.text === "string") {
    return part.thought === true || part.type === "reasoning" ? { label: "思考", text: part.text } : { text: part.text };
  }
  return display(part);
}

function readMessage(original: unknown, calls: Map<string, string>, system = false, afterTools = false): RequestMessage {
  const message = object(original) ? original : { content: original };
  const content = message.parts ?? message.content;
  let role = system ? "system" : string(message.role);
  if (role === "model") role = "assistant";
  if (role === "user" && Array.isArray(content) && content.length && content.every(part => object(part) && object(part.functionResponse))) {
    role = "tool";
  }
  if (afterTools && role === "user" && Array.isArray(content)) {
    const images = supplementalImages(content, calls);
    if (images) return { role: "tool", protocolRole: "user", parts: images, original };
  }
  const parts: RequestPart[] = [];
  for (const key of ["reasoning_content", "reasoning", "reasoning_text", "reasoning_details"]) {
    if (message[key]) parts.push({ label: "思考", ...display(message[key]) });
  }
  if (Array.isArray(content)) {
    const id = string(message.tool_call_id ?? message.toolCallId);
    const tool = role === "tool" ? { name: string(message.name) || calls.get(id) || "", id } : undefined;
    for (const part of content) {
      const parsed = imagePart(part, tool) ?? contentPart(part, calls);
      parts.push(parsed);
      if (object(part) && object(part.functionResponse) && Array.isArray(part.functionResponse.parts)) {
        for (const nested of part.functionResponse.parts) {
          const image = imagePart(nested, parsed.tool);
          if (image) parts.push(image);
        }
      }
    }
  } else if (content != null && content !== "") {
    const id = string(message.tool_call_id ?? message.toolCallId);
    parts.push(role === "tool" ? toolPart("工具结果", message.name ?? calls.get(id), id, content) : display(content));
  }
  if (Array.isArray(message.tool_calls)) {
    for (const call of message.tool_calls) {
      const fn = object(call) && (call.function ?? call.custom);
      parts.push(object(call) && object(fn) ? callPart(fn, call.id, calls) : display(call));
    }
  }
  if (!parts.length) parts.push({ ...display(original), compact: "" });
  const protocolRole = parts.some(part => part.image) ? string(message.role) : undefined;
  return { role, parts, original, ...(protocolRole && { protocolRole }) };
}

function toolDeclarations(tools: unknown): string[] | undefined {
  if (tools == null) return [];
  if (!Array.isArray(tools)) return;
  const declarations: string[] = [];
  for (const tool of tools) {
    if (!object(tool)) return;
    const group = tool.functionDeclarations ?? [tool.function ?? tool.custom ?? tool];
    if (!Array.isArray(group)) return;
    for (const definition of group) {
      if (!object(definition) || !string(definition.name)) return;
      declarations.push(JSON.stringify(definition));
    }
  }
  return declarations;
}

export function requestPayload(body: string) {
  try {
    const data: unknown = JSON.parse(body);
    if (!object(data)) return;
    const calls = new Map<string, string>();
    const vertex = !Array.isArray(data.messages);
    const source = vertex ? data.contents : data.messages;
    if (!Array.isArray(source)) return;
    const messages = source.map((message, index) => {
      const previous: unknown = source[index - 1];
      const before: unknown = source[index - 2];
      const afterTools = object(previous) && (previous.role === "tool" ||
        (previous.role === "assistant" && previous.content === "I have processed the tool results." && object(before) && before.role === "tool"));
      return readMessage(message, calls, false, afterTools);
    });
    if (vertex && data.systemInstruction !== undefined) messages.unshift(readMessage(data.systemInstruction, calls, true));
    return { messages, declarations: toolDeclarations(data.tools) };
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof RangeError) return;
    throw error;
  }
}

export function requestMessages(body: string): RequestMessage[] | undefined {
  return requestPayload(body)?.messages;
}

// Only mark additions when all prior wire messages remain an unchanged prefix.
// A missing turn or rewritten context cannot establish which messages were appended.
export function addedFrom(current: RequestMessage[], previous: RequestMessage[] | undefined): number | undefined {
  if (!previous || previous.length > current.length) return;
  for (const [index, message] of previous.entries()) {
    if (JSON.stringify(message.original) !== JSON.stringify(current[index]?.original)) return;
  }
  return previous.length;
}
