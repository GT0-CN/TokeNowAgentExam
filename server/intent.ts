import { z } from "zod";
import { attributes, type Attributes } from "./task-fields.ts";

const target = z.string().trim().min(1);
function normalizeEffort(value: unknown) {
  if (typeof value !== "string") return value;
  const word = value.trim().replace(/^(?:非常|特别|比较|相当|十分|很|挺|较|偏)/, "");
  if (/^(?:高|大|重|多|繁重|沉重|庞大|巨大|费劲|费力|耗时|繁琐|吃力)$/.test(word)) return "大";
  if (/^(?:适中|中等|一般|普通|中)$/.test(word)) return "中";
  if (/^(?:低|小|轻|少|轻松|轻量|轻微|省力|省事)$/.test(word)) return "小";
  return value;
}

// The model interprets free-form descriptions. Normalize common raw labels as a fallback.
const intentAttributes = attributes.extend({
  effort: z.preprocess(normalizeEffort, attributes.shape.effort),
});

export const intentSchema = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("create"),
    title: z.string(),
    titleParts: z.array(target).min(1).optional(),
    fields: intentAttributes,
    parent: target.optional(),
  }),
  z.strictObject({
    action: z.literal("update"),
    target,
    fields: intentAttributes.refine((v) => Object.keys(v).length > 0),
  }),
  z.strictObject({ action: z.enum(["complete", "delete", "children", "status"]), target }),
  z.strictObject({
    action: z.literal("list"),
    filters: intentAttributes.extend({ done: z.boolean().optional() }).optional(),
  }),
  z.strictObject({ action: z.literal("select"), index: z.number().int().positive() }),
  z.strictObject({ action: z.enum(["due", "help"]) }),
]);
export type Intent = z.infer<typeof intentSchema>;
export function localDate(offset = 0) {
  const d = new Date();
  d.setDate(d.getDate() + offset);
  return [
    d.getFullYear(),
    String(d.getMonth() + 1).padStart(2, "0"),
    String(d.getDate()).padStart(2, "0"),
  ].join("-");
}
function extractFields(text: string) {
  const fields: Attributes = {};
  const rest = text
    .replace(/优先级\s*(?:设为|改为|为)?\s*([高中低])|([高中低])优先级/g, (_, a, b) => {
      fields.priority = a || b;
      return "";
    })
    .replace(/工作量\s*(?:设置为|设为|改为|为)?\s*(?:较|偏)?([小中大低高])/g, (_, v) => {
      fields.effort = v === "低" ? "小" : v === "高" ? "大" : v;
      return "";
    })
    .replace(
      /(?:截止(?:日期)?|到期日)\s*(?:设为|改为|为|到)?\s*(今天|明天|后天|\d{4}-\d{2}-\d{2})|(今天|明天|后天|\d{4}-\d{2}-\d{2})(?:到期|截止)/g,
      (_, a, b) => {
        const date = a || b;
        fields.dueDate = /^\d/.test(date)
          ? date
          : localDate(["今天", "明天", "后天"].indexOf(date));
        return "";
      },
    )
    .replace(/^[\s，,、：:]+|[\s，,、：:]+$/g, "")
    .trim();
  return { rest, fields };
}
export function isQuestion(input: string) {
  return /[？?]|(?:吗|么|呢|了没|没有)[。！!\s]*$|是否|是不是|有没有|能不能|可不可以|能否|怎么|如何|请问|哪些|多少|什么时候/.test(
    input,
  );
}

function listIntent(text: string): Intent | undefined {
  if (
    !/^(?:再)?(?:给我|帮我)?(?:只看|筛选|看看|查看|列出|显示|查询)|哪些|有什么|^(?:清单|任务列表)$/.test(
      text,
    )
  )
    return;
  if (/或者|或是|或/.test(text)) return { action: "help" };
  const { fields } = extractFields(text.replace(/([小中大低高])工作量/g, "工作量$1"));
  const pending = /未完成|待完成|待处理|待办/.test(text);
  const completed = /已完成|已经完成/.test(text);
  const filters = { ...fields, ...(pending !== completed ? { done: completed } : {}) };
  if (/到期|截止/.test(text) && !filters.dueDate) {
    const date = text.match(/今天|明天|后天|\d{4}-\d{2}-\d{2}/)?.[0];
    if (date)
      filters.dueDate = /^\d/.test(date) ? date : localDate(["今天", "明天", "后天"].indexOf(date));
  }
  if (filters.dueDate && filters.done === undefined && !completed) filters.done = false;
  if (
    filters.dueDate === localDate() &&
    filters.done === false &&
    !filters.priority &&
    !filters.effort
  )
    return { action: "due" };
  return { action: "list", filters };
}

function actionTarget(text: string) {
  const match = text.match(
    /^(?:请问)?(?:[啊嗯哦][，,、\s]*)?(?:我的)?(.+?)(?:是否|是不是|有没有)?(?:已经)?(买|送|洗|取|写)(?:好|完|到)(?:了)?(?:吗|么|没有|没)?$/,
  );
  return match ? match[2] + match[1] : undefined;
}
export function parseIntent(input: string): Intent | undefined {
  const text = input
    .trim()
    .replace(/[。！!？?]+$/, "")
    .replace(/^(?:请|麻烦)(?:你)?/, "")
    .trim();
  const quoted = text.match(/^把[“「‘](.+)[”」’]记下来$/);
  if (quoted) return { action: "create", title: quoted[1], fields: {} };
  let m = text.match(/^(?:查看|看看|列出)(.+?)的子任务$/);
  if (m) return { action: "children", target: m[1] };
  if (isQuestion(input)) {
    const query = listIntent(text);
    if (query) return query;
    const status = text
      .replace(/^(?:请问|想问一下)/, "")
      .match(
        /^(.+?)(?:是否|是不是|有没有)?(?:已经)?(?:已完成|完成|买好|洗好|做好|做好了|做完|好了)(?:了)?(?:吗|么|呢|没|没有)?$/,
      );
    const specific = actionTarget(text);
    if (specific || status) return { action: "status", target: specific ?? status![1] };
  }
  if (
    /不要|先别|还没|没有完成|别删|不用|不想|如果|假如|然后|(?<=.)(?:并且|同时|并|再)(?:把|将|帮我)?(?:删除|完成|添加|移除|创建|标记)(?!$)|[，,](?:再|并)(?:把|将)?/.test(
      text,
    )
  )
    return { action: "help" };
  m = text.match(
    /^(?:给|为|在)(.+?)(?:下|下面)?(?:添加|新增|创建|加)(?:一个|一条)?子任务[：: ]*(.+)$/,
  );
  if (m) {
    const { rest, fields } = extractFields(m[2]);
    return { action: "create", parent: m[1], title: rest, fields };
  }
  m = text.match(
    /^(?:帮我|给我|请|再)?(?:记一下|记一条|记下|添加|新增|新建|创建|提醒我)(?:一个|一条)?(?:待办|任务)?[：: ]*(.*)$/,
  );
  if (m) {
    const { rest, fields } = extractFields(m[1]);
    return { action: "create", title: rest, fields };
  }
  const list = listIntent(text);
  if (list) return list;
  m = text.match(
    /^(?:把|将|设置|修改)?(.+?)(?:的)?(?:设置|调整|改)?(?:为|成)?[，, ]*((?:优先级|[高中低]优先级|工作量|截止|到期日).*)$/,
  );
  if (m) {
    const { rest, fields } = extractFields(m[2]);
    if (!rest && Object.keys(fields).length) return { action: "update", target: m[1], fields };
  }
  m =
    text.match(/^(?:帮我)?(?:删除|删掉|移除)(.+)$/) ??
    text.match(/^(?:把|将)?(.+?)(?:这条(?:任务)?)?(?:删除|删掉|移除)(?:吧)?$/);
  if (m) return { action: "delete", target: m[1] };
  const specific = actionTarget(text);
  if (specific && text.endsWith("了")) return { action: "complete", target: specific };
  m =
    text.match(
      /^(?:把|将)?(.+?)(?:已经)?(?:标记为已完成|标为完成|标记完成|已完成|(?<!未|没|不)完成(?:了)?|做完了|洗好了|买好了|好了)$/,
    ) ?? text.match(/^(?:完成)(.+)$/);
  if (m) return { action: "complete", target: m[1] };
}

// A closed vocabulary prevents an arbitrary clause from being mistaken for a noun.
const simpleNouns = new Set(
  "清单 任务列表 待办列表 任务 待办 牛奶 面包 快递 报告 周报 资料 邮件 表格 衣服 作业 文件 会议 账单 苹果 水果 咖啡".split(
    " ",
  ),
);
export function simpleIntent(text: string): Intent | undefined {
  if (/^(清单|任务列表|待办列表)$/.test(text)) return { action: "list" };
  const words = text.match(/^(查看|列出|显示|查询|删除|完成|添加|新增|创建|买|取|写|洗)(.+)$/);
  if (!words || !simpleNouns.has(words[2])) return;
  const [, verb, noun] = words;
  if (/^(查看|列出|显示|查询)$/.test(verb)) {
    if (/^(任务列表|待办列表|清单|任务|待办)$/.test(noun)) return { action: "list" };
    return { action: "status", target: noun };
  }
  if (verb === "删除" || verb === "完成")
    return { action: verb === "删除" ? "delete" : "complete", target: noun };
  return { action: "create", title: /^(买|取|写|洗)$/.test(verb) ? text : noun, fields: {} };
}
