/**
 * Code that runs inside the Naukri page, kept as plain JavaScript strings.
 *
 * Why strings: the CLI runs through tsx, which rewrites every named helper function
 * (`const visible = (el) => …`) into `__name(…)` — a helper that exists in Node but not in the
 * browser, so a page.evaluate() callback with inner helpers fails with "__name is not defined".
 * Strings are never rewritten. Each script is a function expression taking one JSON argument.
 */
import { Page } from "playwright";

export function runPageScript<T>(page: Page, script: string, arg: unknown): Promise<T> {
  return page.evaluate(`(${script})(${JSON.stringify(arg)})`) as Promise<T>;
}

/** arg: { sel, closed } → "already_applied" | "login" | "external" | "apply" | "closed" | "unknown" */
export const JOB_PAGE_STATE_JS = `function (arg) {
  var sel = arg.sel;
  function visible(el) {
    var r = el.getBoundingClientRect();
    var s = window.getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none";
  }
  function has(s) { return Array.prototype.some.call(document.querySelectorAll(s), visible); }
  var buttons = Array.prototype.filter.call(document.querySelectorAll("button, a[role='button']"), visible)
    .map(function (b) { return (b.textContent || "").replace(/\\s+/g, " ").trim().toLowerCase(); });
  if (has(sel.alreadyApplied) || buttons.indexOf("applied") >= 0) return "already_applied";
  if (has(sel.loginToApply) || buttons.some(function (t) { return /^(login|register) to apply/.test(t); })) return "login";
  if (has(sel.companySite) || buttons.indexOf("apply on company site") >= 0) return "external";
  if (has(sel.apply) || buttons.indexOf("apply") >= 0) return "apply";
  if (new RegExp(arg.closed, "i").test((document.body && document.body.innerText) || "")) return "closed";
  return "unknown";
}`;

/** arg: selectors → { label, kind, options: [{label, id}], userCount, canSkip, done? } | null (no chatbot open) */
export const CHAT_QUESTION_JS = `function (sel) {
  function visible(el) {
    var r = el.getBoundingClientRect();
    var s = window.getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none";
  }
  function clean(t) { return (t || "").replace(/\\s+/g, " ").trim(); }
  var drawer = Array.prototype.find.call(document.querySelectorAll(sel.chatbot), visible);
  if (!drawer) return null;
  function labelEl(input) { return input.id ? drawer.querySelector('label[for="' + CSS.escape(input.id) + '"]') : null; }
  function labelFor(input) {
    var l = labelEl(input);
    return clean((l && l.textContent) || (input.closest("label") && input.closest("label").textContent) ||
      (input.parentElement && input.parentElement.textContent) || input.value);
  }
  function inputs(type) {
    return Array.prototype.filter.call(drawer.querySelectorAll('input[type="' + type + '"]'), function (i) {
      var l = labelEl(i);
      return visible(i) || (l && visible(l));
    });
  }
  var botTexts = Array.prototype.map.call(drawer.querySelectorAll(sel.botMessage), function (b) { return clean(b.textContent); });
  var userCount = drawer.querySelectorAll(sel.userMessage).length;
  // Not a question yet while: our reply is the newest message, the newest bot bubble is empty
  // (the "…" typing indicator), or the newest bot message is the greeting before the questions.
  var thread = drawer.querySelectorAll(sel.botMessage + ", " + sel.userMessage);
  var waiting = thread.length > 0 && thread[thread.length - 1].matches(sel.userMessage);
  var newest = botTexts.length > 0 ? botTexts[botTexts.length - 1] : "";
  var greeting = new RegExp(sel.greeting, "i").test(newest);
  // The closing message ("Thank you for your responses.") ends the chat: Naukri then applies.
  var done = !waiting && new RegExp(sel.closing, "i").test(newest);
  if (done) return { label: "", kind: "text", options: [], userCount: userCount, canSkip: false, done: true };
  var label = waiting || !newest || greeting ? "" : newest;
  function opts(list) { return list.map(function (i) { return { label: labelFor(i), id: i.id }; }); }
  // "Skip this question" is a chip but not an answer: report it as canSkip, never as an option.
  var skipRe = new RegExp(sel.skip, "i");
  var chipTexts = [];
  var canSkip = false;
  Array.prototype.forEach.call(drawer.querySelectorAll(sel.chip), function (c) {
    if (!visible(c)) return;
    var t = clean(c.textContent);
    if (!t) return;
    if (skipRe.test(t)) { canSkip = true; return; }
    if (chipTexts.indexOf(t) < 0) chipTexts.push(t); // a chip and its inner element can both match
  });
  var radios = inputs("radio");
  if (radios.length > 0) return { label: label, kind: "radio", options: opts(radios), userCount: userCount, canSkip: canSkip };
  var boxes = inputs("checkbox");
  if (boxes.length > 0) return { label: label, kind: "checkbox", options: opts(boxes), userCount: userCount, canSkip: canSkip };
  if (chipTexts.length > 0) {
    return { label: label, kind: "chips", options: chipTexts.map(function (t) { return { label: t, id: "" }; }), userCount: userCount, canSkip: canSkip };
  }
  return { label: label, kind: "text", options: [], userCount: userCount, canSkip: canSkip };
}`;

/** arg: null → job cards on a Naukri search page (fallback when the search JSON wasn't captured). */
export const SEARCH_CARDS_JS = `function () {
  function text(root, sel) { var el = root.querySelector(sel); return ((el && el.textContent) || "").replace(/\\s+/g, " ").trim(); }
  var out = [];
  Array.prototype.forEach.call(document.querySelectorAll("[data-job-id]"), function (card) {
    var a = card.querySelector("a.title, a[class*='title']");
    var jobId = card.getAttribute("data-job-id") || "";
    var company = text(card, "a.comp-name, [class*='comp-name']");
    if (!a || !jobId || !company) return;
    out.push({
      jobId: jobId,
      title: (a.textContent || "").trim(),
      company: company,
      url: a.href,
      location: text(card, ".locWdth, [class*='loc']"),
      experience: text(card, ".expwdth, [class*='exp']"),
      salary: text(card, "[class*='sal']"),
      skills: Array.prototype.map.call(card.querySelectorAll(".tag-li, [class*='tag'] li"), function (li) { return (li.textContent || "").trim(); })
        .filter(Boolean).join(", "),
      descriptionHtml: text(card, ".job-desc, [class*='job-desc']"),
      postedAt: ""
    });
  });
  return out;
}`;
