import type { ChatMessage } from "../shared/chat.ts";
import type { Task, TaskStore } from "./task-store.ts";
import { titleSchema } from "./task-fields.ts";
import {
  intentSchema,
  isQuestion,
  localDate,
  parseIntent,
  simpleIntent,
  type Intent,
} from "./intent.ts";
import { getModelClient, model } from "./model.ts";

const help = "可以说“帮我记一下买牛奶”“牛奶买好了”或“查看清单”。请一次说明一项操作。";
async function interpret(messages: ChatMessage[], onModelCall?: () => void) {
  if (!process.env.DEEPSEEK_API_KEY) return;
  const client = getModelClient();
  onModelCall?.();
  const response = await client.chat.completions.create(
    {
      model,
      response_format: { type: "json_object" },
      messages: [
        {
          role: "system",
          content:
            "解析最后一句用户话，仅输出 JSON。action 为 create（title、fields、可选parent），update（target、fields），complete/delete/children/status（target），list（可选 filters，包括 priority、effort、done、dueDate，各条件同时满足），due/help（无参数）。问句只查询或澄清。fields 可含 dueDate(YYYY-MM-DD)、priority(高中低之一)、effort(小、中、大)。创建、修改、筛选时按整句对工作投入的描述归档，不依赖固定词表。比如“得花不少功夫”表示大，“正常投入”表示中，“顺手就能搞定”表示小。结合否定、程度和上下文判断；只说紧急或重要不能推出工作量。仅说“比以前轻一点”等无法确定绝对档位的表达应返回 help 并要求澄清。今天是" +
            localDate() +
            '。创建时从最后一句提炼简短、可执行的标题，保留动作、对象、数量、收件人、地点和必要限定。省去请求话术、语气词；日期存入 dueDate，具体时刻若有则保留在标题。titleParts 按原顺序列出组成标题的原文片段，拼接即 title。例：今儿得送点牛奶 → title 为送牛奶，titleParts 为[送,牛奶]，dueDate 为今天；明天得给奶奶送两瓶牛奶 → title 为给奶奶送两瓶牛奶。勿添加原话以外的信息。其他动作的目标和父项须摘自用户原话。为单个任务指定多个属性仍是一个动作：今天到期、高优先级、工作量较大分别写入 dueDate、priority、effort（大），不要放入标题。修改已有任务的示例：把写报告任务优先级改为低 → {"action":"update","target":"写报告","fields":{"priority":"低"}}。用户回复编号时返回 select 和正整数 index。否定、引用、多个独立操作或含糊请求返回 help。',
        },
        ...messages.slice(-5),
      ],
    },
    { timeout: 8000, maxRetries: 0 },
  );
  return JSON.parse(response.choices[0]?.message.content || "null");
}
function hasSourceTitle(text: string, title: string, parts = [title]) {
  if (parts.join("") !== title) return false;
  let offset = 0;
  for (const part of parts) {
    const index = text.indexOf(part, offset);
    if (index < 0) return false;
    offset = index + part.length;
  }
  return true;
}
function describe(task: Task, all: Task[]) {
  const parent = task.parentId && all.find((t) => t.id === task.parentId);
  const detail = [
    parent && "属于「" + parent.title + "」",
    task.dueDate && "截止 " + task.dueDate,
    task.priority && "优先级" + task.priority,
    task.effort && "工作量" + task.effort,
  ].filter(Boolean);
  return task.title + (detail.length ? "（" + detail.join(" · ") + "）" : "");
}
function summary(tasks: Task[], all: Task[]) {
  if (!tasks.length) return "目前没有任务。";
  return [false, true]
    .map((done) => {
      const group = tasks.filter((t) => t.done === done);
      return (
        (done ? "已完成" : "待办") +
        "（" +
        group.length +
        "）" +
        group.map((t) => "\n" + (done ? "✓ " : "□ ") + describe(t, all)).join("")
      );
    })
    .join("\n\n");
}
type Selection = { request: string; intent: Intent; candidates: Task[] };
export function createAgent(
  tasks: TaskStore,
  infer: (messages: ChatMessage[], onModelCall?: () => void) => Promise<unknown> = interpret,
) {
  const pending = new Map<string, Selection>();
  return async (messages: ChatMessage[], onModelCall?: () => void): Promise<string> => {
    const text = messages.at(-1)!.content.trim();
    let intent = simpleIntent(text);
    let selected: Task | undefined;
    if (!intent) {
      let output: unknown;
      try {
        output = await infer(messages, onModelCall);
      } catch {
        return "模型暂时无法解析这句话，请稍后重试。";
      }
      if (output === undefined) return "这句话需要模型解析。请在本地配置 DeepSeek API 密钥后重试。";
      const parsed = intentSchema.safeParse(output);
      // After inference, reconcile explicit edits against the fields the user actually supplied.
      const explicit = /^(?:把|将).+(?:改为|设为|设置为)/.test(text)
        ? parseIntent(text)
        : undefined;
      if (explicit?.action === "update") {
        intent = explicit;
      } else if (parsed.success) {
        intent = parsed.data;
      } else {
        return "模型返回的操作格式不完整，请说明要处理的任务和修改内容。";
      }
      if (intent.action === "select") {
        const selection = pending.get(messages.at(-3)?.content + "\n" + messages.at(-2)?.content);
        const choice = text.match(/^(?:第)?([1-9]\d*|[一二三四五六七八九])(?:个|项|条)?[。！]?$/);
        if (!choice || !selection) return "请重新说明要处理的任务。";
        const index = Number(choice[1]) || "一二三四五六七八九".indexOf(choice[1]) + 1;
        selected = selection.candidates[index - 1];
        if (!selected || index !== intent.index) return "编号未匹配，请重新说明任务。";
        intent = selection.intent;
      } else if (intent.action === "create") {
        if (
          !hasSourceTitle(text, intent.title, intent.titleParts) ||
          (intent.parent && !text.includes(intent.parent))
        )
          return "请再说一下要做的事，我没有识别出准确的任务标题。";
      } else if ("target" in intent) {
        // Recover the action verb in object-first Chinese (“牛奶买好了” → “买牛奶”).
        const wording = parseIntent(text);
        if (
          wording?.action === intent.action &&
          "target" in wording &&
          (intent.action === "complete" || intent.action === "status") &&
          wording.target.includes(intent.target)
        ) {
          intent = { ...intent, target: wording.target };
        } else if (
          !text.includes(intent.target) &&
          !(
            wording &&
            "target" in wording &&
            wording.action === intent.action &&
            wording.target === intent.target
          )
        )
          return help;
      }
    }
    const valid = intentSchema.safeParse(intent);
    if (!valid.success) return intent ? "请检查日期、优先级、工作量或任务名称。" : help;
    intent = valid.data;
    if (intent.action === "help") return help;
    if (isQuestion(text) && ["create", "update", "complete", "delete"].includes(intent.action)) {
      return "你是在询问这项操作吗？如需更改，请直接说明要执行的操作。";
    }
    const all = tasks.list();
    if (intent.action === "list") {
      const conditions = Object.entries(intent.filters ?? {});
      if (!conditions.length) return summary(all, all);
      const matches = all.filter((task) =>
        conditions.every(([field, value]) => task[field] === value),
      );
      return matches.length ? summary(matches, all) : "没有符合条件的任务。";
    }
    if (intent.action === "due") {
      const today = localDate();
      const due = all.filter((t) => !t.done && t.dueDate === today);
      return due.length ? "今天到期\n" + summary(due, all) : "今天没有到期的待办。";
    }
    const query =
      intent.action === "create" ? intent.parent : "target" in intent ? intent.target : undefined;
    let match: Task | undefined;
    if (query) {
      const raw = query.trim();
      const spoken = raw.replace(/^(?:[啊嗯哦]+[，,、\s]*)?(?:我的)?/, "").trim();
      const names = [raw];
      if (
        intent.action === "complete" ||
        intent.action === "status" ||
        intent.action === "update"
      ) {
        names.push(spoken, spoken.replace(/(?:这(?:个|项|条)|的)?(?:任务|待办)$/, "").trim());
      }
      let name = raw;
      let candidates: Task[] = [];
      for (const variant of new Set(names.filter(Boolean))) {
        name = variant;
        const exact = all.filter((task) => task.title === name);
        candidates = exact.length ? exact : all.filter((task) => task.title.includes(name));
        if (candidates.length) break;
      }
      if (selected) {
        match = candidates.find((t) => t.id === selected.id && t.title === selected.title);
        if (!match) return "候选任务已变化，请重新说明。";
      } else if (candidates.length > 1) {
        const prompt =
          "匹配到多条任务，请回复编号。\n" +
          candidates
            .map(
              (t, i) =>
                i +
                1 +
                ". " +
                describe(t, all) +
                " · " +
                (t.done ? "已完成" : "待办") +
                " [" +
                (candidates.some(
                  (other) => other.id !== t.id && other.id.startsWith(t.id.slice(0, 8)),
                )
                  ? t.id
                  : t.id.slice(0, 8)) +
                "]",
            )
            .join("\n");
        pending.set(text + "\n" + prompt, { request: text, intent, candidates });
        if (pending.size > 100) pending.delete(pending.keys().next().value!);
        return prompt;
      } else match = candidates[0];
      if (!match) return "找不到「" + name + "」，请查看清单。";
    }
    if (intent.action === "create") {
      const title = titleSchema.safeParse(intent.title);
      if (!title.success) return "请提供 1 至 200 个字符的任务标题。";
      const created = tasks.create(title.data, {
        ...intent.fields,
        ...(match ? { parentId: match.id } : {}),
      });
      return "已添加：" + describe(created, all);
    }
    if (!match) return help;
    if (intent.action === "status")
      return "「" + match.title + "」当前状态：" + (match.done ? "已完成" : "待办") + "。";
    if (intent.action === "children") {
      const children = all.filter((t) => t.parentId === match.id);
      return children.length ? summary(children, all) : "这项任务还没有子任务。";
    }
    if (intent.action === "delete") {
      if (all.some((t) => t.parentId === match.id)) return "请先删除该任务下的子任务。";
      return tasks.remove(match.id) ? "已删除「" + match.title + "」。" : "目标已不存在。";
    }
    if (intent.action === "complete" && match.done) return "「" + match.title + "」已经完成。";
    if (intent.action === "complete" || intent.action === "update") {
      const updated = tasks.update(
        match.id,
        intent.action === "update" ? intent.fields : { done: true },
      );
      return updated
        ? (intent.action === "complete" ? "已完成：" : "已更新：") + describe(updated, all)
        : "目标已不存在。";
    }
    return help;
  };
}
