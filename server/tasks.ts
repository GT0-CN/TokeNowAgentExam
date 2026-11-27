import { Router } from "express";
import { createSchema, updateSchema } from "./task-fields.ts";
import type { TaskStore } from "./task-store.ts";

const taskNotFound = { error: "找不到这条任务。" };

export function taskRouter(tasks: TaskStore) {
  const router = Router();

  router.get("/", (_req, res) => {
    res.json(tasks.list());
  });

  router.post("/", (req, res) => {
    const input = createSchema.safeParse(req.body);
    if (!input.success) {
      return res.status(400).json({ error: "请检查任务标题（1 至 200 个字符）、日期和任务属性。" });
    }
    const { title, ...fields } = input.data;
    if (fields.parentId && !tasks.list().some((task) => task.id === fields.parentId))
      return res.status(404).json(taskNotFound);
    res.status(201).json(tasks.create(title, fields));
  });

  router.patch("/:id", (req, res) => {
    const input = updateSchema.safeParse(req.body);
    if (!input.success) {
      return res.status(400).json({ error: "请提供有效的任务修改字段。" });
    }

    const updated = tasks.update(req.params.id, input.data);
    if (!updated) return res.status(404).json(taskNotFound);
    res.json(updated);
  });

  router.delete("/:id", (req, res) => {
    if (tasks.list().some((task) => task.parentId === req.params.id))
      return res.status(409).json({ error: "请先处理并删除子任务。" });
    if (!tasks.remove(req.params.id)) return res.status(404).json(taskNotFound);
    res.sendStatus(204);
  });

  return router;
}
