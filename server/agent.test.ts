import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createAgent } from "./agent.ts";
import { createJsonTaskStore } from "./task-store.ts";
import type { ChatMessage } from "../shared/chat.ts";

import { parseIntent } from "./intent.ts";

async function fixture(
  t: TestContext,
  infer: (messages: ChatMessage[]) => Promise<unknown> = async (messages) => {
    const text = messages.at(-1)!.content;
    return text === "第二个" ? { action: "select", index: 2 } : parseIntent(text);
  },
) {
  const directory = await mkdtemp(join(tmpdir(), "xiaoming-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, "tasks.json");
  const store = createJsonTaskStore(file);
  const reply = createAgent(store, infer);
  const messages: ChatMessage[] = [];
  async function say(content: string) {
    messages.push({ role: "user", content });
    const answer = await reply(messages);
    messages.push({ role: "assistant", content: answer });
    return answer;
  }
  return { file, store, say };
}
test("六轮验收与重新加载", async (t) => {
  const { say, store, file } = await fixture(t);
  await say("帮我记一下买牛奶");
  await say("再记一条取快递");
  const [milk, parcel] = store.list();
  assert.match(await say("我有哪些任务？"), /待办（2）/);
  await say("牛奶买好了");
  assert.deepEqual(store.list(), [{ ...milk, done: true }, parcel]);
  await say("取快递这条删掉吧");
  assert.match(await say("再给我看看清单"), /已完成（1）\n✓ 买牛奶/);
  assert.deepEqual(createJsonTaskStore(file).list(), [{ ...milk, done: true }]);
});
test("日期、层级和属性独立管理", async (t) => {
  const { say, store } = await fixture(t);
  await say("帮我记一下写报告，今天到期，高优先级，工作量大");
  await say("给写报告添加子任务查资料，明天到期");
  const [parent, child] = store.list();
  assert.equal(child.parentId, parent.id);
  assert.match(await say("查看写报告的子任务"), /查资料/);
  assert.equal(parent.priority, "高");
  assert.equal(parent.effort, "大");
  const due = await say("今天有哪些任务到期？");
  assert.match(due, /写报告/);
  assert.doesNotMatch(due, /查资料/);
  await say("把写报告的优先级改为低");
  await say("把写报告的工作量改为小");
  assert.equal(store.list()[0].priority, "低");
  assert.equal(store.list()[0].effort, "小");
  await say("完成写报告");
  assert.match(await say("今天有哪些任务到期？"), /没有/);
  assert.match(await say("删除写报告"), /先/);
  await say("完成查资料");
  await say("删除查资料");
  await say("删除写报告");
  assert.deepEqual(store.list(), []);
});
test("歧义、失效候选和否定均不会误改", async (t) => {
  const { say, store } = await fixture(t);
  store.create("买牛奶");
  const second = store.create("送牛奶");
  await say("牛奶还没买好");
  await say("先别删牛奶");
  assert.match(await say("牛奶好了"), /回复编号/);
  assert.deepEqual(
    store.list().map((t) => t.done),
    [false, false],
  );
  await say("第二个");
  assert.deepEqual(
    store.list().map((t) => t.done),
    [false, true],
  );
  await say("删除牛奶");
  store.remove(second.id);
  assert.match(await say("第二个"), /已变化/);
  assert.equal(store.list().length, 1);
});
test("标题与日期校验、损坏文件及模型异常", async (t) => {
  const { say, store, file } = await fixture(t, async (messages) => {
    const text = messages.at(-1)!.content;
    if (text === "随便聊聊") throw Error("timeout");
    return parseIntent(text);
  });
  await say("帮我记一下");
  await say("帮我记一下" + "牛".repeat(201));
  await say("帮我记一下买菜，截止2026-02-30");
  await say("随便聊聊");
  assert.equal(store.list().length, 0);
  await say("帮我记一下" + "牛".repeat(200));
  assert.equal(store.list().length, 1);
  await writeFile(file, "broken");
  await assert.rejects(say("添加买菜"));
  assert.equal(await readFile(file, "utf8"), "broken");
});
test("模型解释口语且目标须来自用户原话", async (t) => {
  let output: unknown = { action: "create", title: "交表", fields: {} };
  const { say, store } = await fixture(t, async () => output);
  await say("交表这事帮我备忘一下");
  assert.equal(store.list()[0].title, "交表");
  output = { action: "delete", target: "交表" };
  await say("随便聊聊");
  output = { action: "unknown" };
  await say("随便聊聊");
  assert.equal(store.list().length, 1);
});

test("状态询问只读；同一事项的陈述句仍可完成", async (t) => {
  const { say, store } = await fixture(t, async (messages) => {
    const text = messages.at(-1)!.content;
    if (text === "牛奶可以划去么") return { action: "delete", target: "牛奶" };
    if (text === "第二个") return { action: "select", index: 2 };
    return parseIntent(text);
  });
  const milk = store.create("买牛奶");
  for (const question of [
    "牛奶买好了？",
    "牛奶买好了吗",
    "牛奶是否完成",
    "删除牛奶?",
    "帮我记一下写报告？",
    "把牛奶的优先级改为高？",
    "牛奶可以划去么",
  ]) {
    const reply = await say(question);
    if (question === "牛奶买好了？") assert.match(reply, /待办/);
    assert.deepEqual(store.list(), [milk]);
  }
  await say("牛奶买好了");
  assert.match(await say("牛奶买好了吗？"), /已完成/);
  assert.deepEqual(store.list(), [{ ...milk, done: true }]);
  store.create("送牛奶");
  assert.match(await say("牛奶买好了？"), /买牛奶.*已完成/);
  assert.match(await say("牛奶完成了吗？"), /回复编号/);
  assert.match(await say("第二个"), /待办/);
  assert.equal(store.list()[1].done, false);
});

test("状态、优先级、日期、工作量同时筛选，仅返回符合全部条件的任务", async (t) => {
  const { say, store } = await fixture(t);
  await say("添加写报告，高优先级，工作量大，明天到期");
  await say("添加交表，高优先级，工作量小，今天到期");
  await say("添加采购，低优先级，工作量大，明天到期");
  await say("完成交表");
  store.create("无属性");
  const before = store.list();
  assert.match(await say("只看高优先级且未完成的任务"), /写报告/);
  assert.doesNotMatch(await say("只看高优先级且未完成的任务"), /交表|采购|无属性/);
  assert.match(await say("查看已完成且今天到期的任务"), /交表/);
  assert.match(await say("列出高优先级且工作量大且明天到期的任务"), /写报告/);
  assert.match(await say("查看低优先级且小工作量的任务"), /没有符合条件/);
  assert.match(await say("查看清单"), /无属性/);
  assert.deepEqual(store.list(), before);
});

test("口语标题可按原文片段精简，保留数量和接收人", async (t) => {
  let output = {
    action: "create",
    title: "给奶奶送两瓶牛奶",
    titleParts: ["给奶奶", "送两瓶牛奶"],
    fields: { dueDate: "2026-11-27" },
  };
  const { say, store } = await fixture(t, async () => output);
  await say("今儿给奶奶得送两瓶牛奶");
  assert.equal(store.list()[0].title, "给奶奶送两瓶牛奶");
  assert.equal(store.list()[0].dueDate, "2026-11-27");
  output = { ...output, title: "送酸奶", titleParts: ["送", "酸奶"] };
  await say("今儿得送点牛奶");
  assert.equal(store.list().length, 1);
});

test("牛奶完成会列出两个匹配项，选择后只完成指定事项", async (t) => {
  const { say, store } = await fixture(t);
  const buy = store.create("买牛奶");
  const parcel = store.create("取快递");
  const deliver = store.create("送牛奶", { dueDate: "2026-11-27" });
  const prompt = await say("牛奶完成");
  assert.match(prompt, /1\. 买牛奶/);
  assert.match(prompt, /2\. 送牛奶/);
  assert.doesNotMatch(prompt, /取快递/);
  assert.deepEqual(store.list(), [buy, parcel, deliver]);
  await say("第二个");
  assert.deepEqual(store.list(), [buy, parcel, { ...deliver, done: true }]);
});

test("口语完成指令保留原任务名优先级，并在多个候选间澄清", async (t) => {
  const { say, store } = await fixture(t);
  const buy = store.create("买牛奶");
  assert.match(await say("啊我的牛奶已经完成了"), /已完成.*买牛奶/);
  const send = store.create("送牛奶");
  const before = store.list();
  assert.match(await say("啊我的牛奶任务已经完成了"), /回复编号/);
  assert.deepEqual(store.list(), before);
  await say("第二个");
  assert.deepEqual(store.list(), [
    { ...buy, done: true },
    { ...send, done: true },
  ]);
  const named = store.create("我的牛奶任务");
  assert.match(await say("啊，我的牛奶任务已经完成了吗？"), /待办/);
  await say("我的牛奶任务已经完成了");
  assert.equal(store.list().find((t) => t.id === named.id)?.done, true);
});

test("买好和送到分别命中同一物品的不同任务", async (t) => {
  const { say, store } = await fixture(t);
  const send = store.create("送牛奶");
  await say("牛奶买好了");
  assert.deepEqual(store.list(), [send]);
  const buy = store.create("买牛奶");
  assert.match(await say("牛奶买好了"), /已完成.*买牛奶/);
  assert.deepEqual(store.list(), [send, { ...buy, done: true }]);
  assert.match(await say("牛奶送到了？"), /送牛奶.*待办/);
  assert.match(await say("牛奶送到了"), /已完成.*送牛奶/);
});

test("只对结构简单且意图明确的输入跳过模型", async (t) => {
  const calls: string[] = [];
  const { say, store } = await fixture(t, async (messages) => {
    const text = messages.at(-1)!.content;
    calls.push(text);
    if (text.includes("工作量较大"))
      return {
        action: "create",
        title: "写报告",
        fields: { dueDate: "2026-11-28", priority: "高", effort: "大" },
      };
    return { action: "help" };
  });
  await say("清单");
  await say("查看清单");
  await say("买牛奶");
  assert.deepEqual(calls, []);
  const complex = "帮我记一下写报告，今天到期，高优先级，工作量较大";
  for (const text of ["牛奶", "牛奶买好了？", complex]) await say(text);
  assert.deepEqual(calls, ["牛奶", "牛奶买好了？", complex]);
  const report = store.list()[1];
  assert.deepEqual(report, {
    id: report.id,
    title: "写报告",
    done: false,
    dueDate: "2026-11-28",
    priority: "高",
    effort: "大",
  });
});

test("明确的属性更新在模型返回 help 或字段格式异常时仍能按原话执行", async (t) => {
  let output: unknown = { action: "help" };
  let calls = 0;
  const { say, store } = await fixture(t, async () => {
    calls++;
    return output;
  });
  const report = store.create("写报告", { priority: "高", effort: "大" });
  const other = store.create("周报", { priority: "高" });
  await say("把写报告任务优先级改为低");
  assert.deepEqual(store.list(), [{ ...report, priority: "低" }, other]);
  output = { action: "update", target: "写报告", priority: "medium" };
  await say("把写报告任务优先级改为中");
  assert.deepEqual(store.list(), [{ ...report, priority: "中" }, other]);
  await say("把写报告任务优先级改为低？");
  assert.equal(store.list()[0].priority, "中");
  assert.equal(calls, 3);
});

test("工作量的低和高分别写入小和大，保留优先级与子任务", async (t) => {
  let calls = 0;
  const { say, store } = await fixture(t, async () => {
    calls++;
    return { action: "update", target: "写报告", fields: { effort: "低" } };
  });
  const report = store.create("写报告", { priority: "低", effort: "大", dueDate: "2026-11-28" });
  const child = store.create("查资料", { parentId: report.id });
  assert.match(await say("把写报告工作量改为低"), /已更新.*工作量小/);
  assert.deepEqual(store.list(), [{ ...report, effort: "小" }, child]);
  await say("把写报告工作量设为较高");
  assert.deepEqual(store.list(), [report, child]);
  assert.equal(calls, 2);
});

test("创建、修改和筛选共享工作量语义档位", async (t) => {
  let output: unknown = { action: "create", title: "报告", fields: { effort: "相当繁重" } };
  const { say, store } = await fixture(t, async () => output);
  await say("报告这事挺费劲，记一下");
  assert.equal(store.list()[0].effort, "大");
  output = { action: "list", filters: { effort: "特别耗时" } };
  assert.match(await say("列出费力的事"), /报告/);
  for (const [word, level] of [
    ["中等", "中"],
    ["很轻松", "小"],
    ["重", "大"],
  ]) {
    output = { action: "update", target: "报告", fields: { effort: word } };
    await say("报告的工作量是" + word);
    assert.equal(store.list()[0].effort, level);
  }
  output = { action: "update", target: "报告", fields: { effort: "紧急" } };
  await say("报告很紧急");
  assert.equal(store.list()[0].effort, "大");
});
