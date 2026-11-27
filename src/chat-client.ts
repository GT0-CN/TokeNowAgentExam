import type { ChatMessage, ChatReply } from "../shared/chat.ts";

export async function requestReply(messages: ChatMessage[]): Promise<ChatReply> {
  const response = await fetch("/api/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ messages: messages.map(({ role, content }) => ({ role, content })) }),
  });
  const body: unknown = await response.json();
  if (typeof body === "object" && body !== null) {
    if (
      response.ok &&
      "reply" in body &&
      typeof body.reply === "string" &&
      "modelCalled" in body &&
      typeof body.modelCalled === "boolean"
    )
      return { reply: body.reply, modelCalled: body.modelCalled };
    if ("error" in body && typeof body.error === "string") throw new Error(body.error);
  }
  throw new Error("服务暂时不可用。");
}
