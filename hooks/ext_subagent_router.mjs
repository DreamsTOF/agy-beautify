import crypto from "node:crypto";
import fs from "node:fs";
import { withStateFileLock } from "../sidecars/beautify_hub/ext_subagent.mjs";
const OPT_OUT_RE = /(?:不要|不用|别|不许|禁止|不).{0,8}(?:外派|派给|交给|子代理|dsh|委派)|\b(?:do not|don't|never|no|without|avoid)\b.{0,24}\b(?:delegat\w*|subagents?|dsh(?:_run)?)\b/i;
const EXPLICIT_DELEGATE_RE = /(?:派给|交给|外派给?|让|叫|使用|调用|用)\s*(?:dsh(?:_run)?\b|deepseek\s*harness|外部子代理)|\b(?:use|call|via|delegate to|run with)\s+(?:dsh(?:_run)?|(?:the )?external subagent)\b/i;
const TOOL_QUESTION_RE = /(?:怎么|如何|何时|为什么).{0,10}(?:dsh|子代理)|(?:dsh|子代理).{0,12}(?:是什么|怎么用|干嘛的)|\b(?:what|how|when|why)\b.{0,32}\bdsh(?:_run)?\b/i;
const CONTINUITY_CRITICAL_RE = new RegExp(
  [
    "\u9AD8\u8D28\u91CF|\u9AD8\u6807\u51C6|\u4E25\u8C28|\u4E25\u683C|\u7CBE\u786E|\u96F6\u8BEF\u5DEE|\u4E00\u4E1D\u4E0D\u82DF|\u4E0D\u8981\u65AD|\u4E0D\u80FD\u65AD|\u522B\u65AD|\u8FDE\u7EED\u6027|\u4E00\u6C14\u5475\u6210|\u6574\u4F53\u6027",
    "\u4ED4\u7EC6|\u7EC6\u81F4|\u9010\u6B65|\u4E00\u6B65\u4E00\u6B65|\u5168\u7A0B\u8DDF|\u8DDF\u5230\u5E95|\u81EA\u5DF1\u6765|\u4EB2\u81EA|\u4F60\u6765\u628A\u63A7|\u628A\u63A7\u8D28\u91CF",
    "\u9010\u5B57\u8282|\u5BF9\u62CD|\u4E00\u81F4\u6027|\u56DE\u5F52|\u4E0D\u56DE\u5F52|\u522B\u56DE\u5F52|\u9A8C\u6536|\u590D\u6838|\u590D\u6838\u4E00\u904D|\u628A\u5173|\u5BA1\u8BA1\u5230\u5E95",
    "\u914D\u7F6E\u51B2\u7A81|\u4E92\u76F8\u6253\u67B6|\u5171\u5B58|\u4F9D\u8D56\u5173\u7CFB|\u8C03\u7528\u94FE|\u4E0A\u4E0B\u6587\u7A97\u53E3|\u72B6\u6001\u673A|\u5E76\u53D1|\u65F6\u5E8F",
    "\u63A5\u7740|\u7EE7\u7EED\u521A\u624D|\u4E0A\u4E00\u6B65|\u521A\u624D\u90A3\u4E2A|\u524D\u9762\u90A3\u4E2A|\u521A\u6539\u5B8C|\u6536\u5C3E|\u6700\u540E\u4E00\u6B65|\u7D27\u63A5\u7740",
    "\\b(strict|continuity|high quality|carefully|concurrency)\\b"
  ].join("|"),
  "i"
);
const SPEED_FIRST_RE = new RegExp(
  [
    "\u5FEB\u901F|\u5FEB\u70B9|\u8D76\u7D27|\u9A6C\u4E0A|\u7ACB\u523B|\u5C3D\u5FEB|\u901F\u5EA6|\u7701\u65F6\u95F4|\u7701token|\u7701 token|\u8D76\u65F6\u95F4|\u6548\u7387\u4F18\u5148",
    "\u5927\u7EB2|\u4EFB\u52A1\u4E66|\u6267\u884C\u8BA1\u5212|\u6309\u8FD9\u4E2A\u6539|\u7167\u8FD9\u4E2A\u505A|\u6309\u6E05\u5355|\u6E05\u5355\u5982\u4E0B|\u6B65\u9AA4\u5982\u4E0B|\u8BA1\u5212\u5982\u4E0B",
    "\u6279\u91CF|\u5168\u90E8\u6539|\u7EDF\u4E00\u6539|\u6279\u91CF\u66FF\u6362|\u6279\u91CF\u91CD\u547D\u540D|\u673A\u68B0|\u91CD\u590D\u52B3\u52A8|\u7167\u6284|\u5957\u6A21\u677F",
    "\u8DD1\u6D4B\u8BD5|\u8DD1\u5355\u6D4B|\u5168\u91CF\u6D4B\u8BD5|npm\\s+test|pytest|vitest|lint|\u6784\u5EFA|\u7F16\u8BD1",
    "\u4E0B\u8F7D.{0,8}\u6821\u9A8C|\u6821\u9A8C.{0,8}\u54C8\u5E0C|\u7B97.{0,4}\u54C8\u5E0C|\u9A8C\u8BC1.{0,6}sha|sha256",
    "\\b(quickly|quick|batch|build|run (?:the )?tests?|bulk)\\b",
    "\u5168\u4ED3|\u5168\u91CF\u626B|\u626B\u4E00\u904D|\u904D\u5386|\u627E\u51FA\u6240\u6709|\u627E\u6240\u6709|\u5217\u51FA\u6240\u6709|\u7EDF\u8BA1\u6240\u6709"
  ].join("|"),
  "i"
);
const READ_ONLY_RE = /只读|(?:不要|不许|别|禁止|不得|不).{0,4}(?:改|写|编辑)|\bread[ -]only\b|\b(?:do not|don't|no|without)\s+(?:edit|write|modif|chang)/i;
const WRITE_RE = /改|修复|写入|新增|创建|重构|迁移|编写|实现|批量替换|重命名|更新|构建|编译|跑.{0,5}(?:单测|测试)|重测|复测|打包|发布|\b(edit|write|fix|refactor|migrate|scaffold|build|run (?:the )?tests?|pytest|vitest|npm\s+test)\b/i;
const DEBUG_RE = /bug|error|报错|异常|失败|排错|排查|根因|诊断|不起作用|不生效|没起作用|crash|debug|trace/i;
const TEST_RE = /测试|单测|pytest|vitest|npm\s+test|lint|test|重测|复测/i;
function selectDifficulty(promptText) {
  const text = String(promptText || "").trim();
  if (!text || text.startsWith("/")) return "neutral";
  if (OPT_OUT_RE.test(text)) return "opt-out";
  if (TOOL_QUESTION_RE.test(text)) return "neutral";
  if (EXPLICIT_DELEGATE_RE.test(text)) return "explicit";
  if (CONTINUITY_CRITICAL_RE.test(text)) return "continuity";
  if (SPEED_FIRST_RE.test(text)) return "speed";
  if (/dsh|外部子代理/i.test(text) && DEBUG_RE.test(text)) return "speed";
  return "neutral";
}
function resolveSmartMatrixRoute(promptText, state) {
  const difficulty = selectDifficulty(promptText);
  if (difficulty !== "speed" && difficulty !== "explicit") {
    return { difficulty, role: null, perm: null };
  }
  const canWrite = ["workspace-write", "danger-full-access"].includes(state?.permissionMode);
  if (!canWrite || READ_ONLY_RE.test(promptText) || !WRITE_RE.test(promptText)) {
    return { difficulty, role: DEBUG_RE.test(promptText) ? "debugger" : "research", perm: "read-only" };
  }
  return { difficulty, role: TEST_RE.test(promptText) ? "tester" : "coder", perm: "workspace-write" };
}
function buildSmartMatrixInstruction(promptText, state, { convId = "", cwd = "" } = {}) {
  const route = resolveSmartMatrixRoute(promptText, state);
  if (route.difficulty === "opt-out" || route.difficulty === "continuity") {
    return { route, systemMessage: "" };
  }
  if (!promptText) {
    return { route, systemMessage: "[dsh-route] \u672C\u8F6E\u5FC5\u987B\u505A\u96BE\u5EA6\xD7\u9700\u6C42\u5224\u5B9A\u3002\u7F3A\u5C11\u7528\u6237\u8F93\u5165\u65F6\u4FDD\u7559\u5F53\u524D\u4EFB\u52A1\u8303\u56F4\uFF0C\u4E0D\u4E3B\u52A8\u8F6C\u6D3E\u3002" };
  }
  const hint = route.difficulty === "explicit" ? "\u7528\u6237\u663E\u5F0F\u6307\u5B9A\u5916\u90E8\u5B50\u4EE3\u7406\uFF0C\u4ECD\u987B\u9075\u5B88\u4EFB\u52A1\u8303\u56F4\u548C\u6743\u9650\u4E0A\u9650\u3002" : route.difficulty === "speed" ? "\u547D\u4E2D\u901F\u5EA6\u6216\u6267\u884C\u8BA1\u5212\u63D0\u793A\uFF0C\u4ECD\u9700\u505A\u96BE\u5EA6\xD7\u9700\u6C42\u5224\u5B9A\u3002" : "\u672C\u8F6E\u5FC5\u987B\u505A\u96BE\u5EA6\xD7\u9700\u6C42\u5224\u5B9A\u3002";
  const args = {
    role_id: route.role || "research",
    permission_mode: route.perm || "read-only",
    ...convId && { conversation_id: convId },
    ...cwd && { cwd }
  };
  const systemMessage = [
    `[dsh-route] ${hint}\u5224\u5B9A\u5FC5\u987B\u7531\u4E3B\u6A21\u578B\u505A\uFF0C\u6309\u7528\u6237\u8BED\u8A00\u7B80\u8FF0\u7ED3\u679C\u3002`,
    "\u3010\u6D3E\u5355\u3011\u6838\u5FC3\u96BE\u70B9=\u4E3B\u6A21\u578B\u8D1F\u8D23\uFF5C\u5916\u56F4=\u6D3E\u7ED9\u5916\u90E8\u5B50\u4EE3\u7406\u6216\u4E0D\u6D3E\uFF5C\u9700\u6C42=\u8D28\u91CF\u6216\u901F\u5EA6",
    "\u6838\u5FC3\u96BE\u70B9\u4E0E\u9AD8\u8FDE\u7EED\u6027\u5DE5\u4F5C\u7559\u5728\u4E3B\u6A21\u578B\u3002\u53EA\u6709\u5177\u5907\u660E\u786E\u7684\u6267\u884C\u8BA1\u5212\uFF0C\u624D\u8003\u8651\u62C6\u5206\u5916\u56F4\u4EFB\u52A1\u3002",
    "\u5916\u56F4\u8C03\u7814\u53EA\u8BFB\u3002\u5916\u56F4\u6267\u884C\u8981\u8D28\u91CF\u5219\u68C0\u67E5\u80FD\u5426\u4FDD\u8D28\uFF0C\u8981\u901F\u5EA6\u5219\u68C0\u67E5\u80FD\u5426\u63D0\u901F\u3002",
    "\u4FDD\u8D28\u56DB\u9879\u5168\u52FE\u624D\u7B97\uFF1A\u8303\u56F4\u4E0E\u9A8C\u6536\u660E\u786E\u3001\u65E0\u9700\u5173\u952E\u5224\u65AD\u3001\u53EF\u72EC\u7ACB\u9A8C\u8BC1\u3001\u4E0D\u4F9D\u8D56\u9690\u542B\u4E0A\u4E0B\u6587\u3002",
    "\u63D0\u901F\u4E09\u9879\u5168\u52FE\u624D\u7B97\uFF1A\u8282\u7701\u65F6\u95F4\u8D85\u8FC7\u4EA4\u63A5\u6210\u672C\u3001\u6709\u8DB3\u591F\u5DE5\u4F5C\u91CF\u3001\u65E0\u6CD5\u7528\u51E0\u6761\u547D\u4EE4\u76F4\u63A5\u5B8C\u6210\u3002\u5C11\u52FE\u4E00\u9879 \u2192 \u4E0D\u6D3E\u3002",
    `\u82E5\u51B3\u5B9A\u5916\u6D3E\uFF0C\u7528 dsh_run\uFF0C\u8865\u5145\u5177\u4F53 task \u4E0E\u9A8C\u6536\u6807\u51C6\u3002\u5EFA\u8BAE\u53C2\u6570\uFF1A${JSON.stringify(args)}`
  ].join("\n");
  return { route, systemMessage };
}
function isReplay(storePath, convId, step, prompt) {
  const digest = (value) => crypto.createHash("sha256").update(value).digest("hex").slice(0, 24);
  const id = digest(convId);
  const fingerprint = digest(JSON.stringify([step, prompt]));
  try {
    return withStateFileLock(storePath, () => {
      let records = {};
      if (fs.existsSync(storePath)) {
        try {
          records = JSON.parse(fs.readFileSync(storePath, "utf8"));
        } catch (error) {
          if (!(error instanceof SyntaxError)) throw error;
        }
      }
      const now = Date.now();
      const recent = Object.entries(records || {}).filter(([, entry]) => Number.isFinite(entry?.time) && entry.time <= now && now - entry.time < 20 * 6e4);
      const store = Object.fromEntries(recent.slice(-80));
      if (store[id]?.fingerprint === fingerprint) return true;
      delete store[id];
      store[id] = { fingerprint, time: now };
      fs.writeFileSync(storePath, JSON.stringify(Object.fromEntries(Object.entries(store).slice(-80))), { mode: 384 });
      return false;
    });
  } catch (error) {
    console.error("[smart-matrix] Replay cache unavailable:", error.code || error.name);
    return false;
  }
}
function routeSmartMatrixTurn(input, state, { dedupPath } = {}) {
  const silent = { route: null, systemMessage: "" };
  if (input?.hookEventName !== "PreInvocation") return silent;
  const hasInvocation = Number.isSafeInteger(input.invocationNum) && input.invocationNum >= 0;
  if (hasInvocation && input.invocationNum !== 0) return silent;
  const convId = String(input.conversationId || "").trim();
  const cwd = String(input.cwd || (Array.isArray(input.workspacePaths) ? input.workspacePaths[0] : "") || "").trim();
  const raw = input.lastUserInput ?? input.prompt ?? input.userPrompt;
  const prompt = typeof raw === "string" ? raw.trim() : "";
  const step = input.initialNumSteps;
  if (!hasInvocation && dedupPath && convId && Number.isSafeInteger(step) && step >= 0 && isReplay(dedupPath, convId, step, prompt)) return silent;
  return buildSmartMatrixInstruction(prompt, state, { convId, cwd });
}
export {
  buildSmartMatrixInstruction,
  resolveSmartMatrixRoute,
  routeSmartMatrixTurn,
  selectDifficulty
};
