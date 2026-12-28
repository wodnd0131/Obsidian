const { Plugin, TFile, Notice, parseYaml, stringifyYaml, moment } = require("obsidian");

const FM = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/;
const split = (text) => {
  const m = text.match(FM);
  return m ? { props: parseYaml(m[1]) || {}, body: text.slice(m[0].length) } : { props: {}, body: text };
};
const empty = (v) => v === null || v === undefined || v === "" || (Array.isArray(v) && !v.length);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

module.exports = class AutoTemplate extends Plugin {
  async onload() {
    this.rules = ((await this.loadData()) || {}).rules || [];
    // 시작할 때 기존 파일마다 create 이벤트가 오므로 준비가 끝난 뒤에 등록한다
    this.app.workspace.onLayoutReady(() => {
      this.registerEvent(this.app.vault.on("create", (f) => this.onCreate(f)));
      this.registerEvent(this.app.vault.on("rename", (f, old) => this.onRename(f, old)));
    });
  }

  findRule(file, props) {
    const byProps = this.rules.find((r) => r.match && Object.entries(r.match).every(([k, v]) => props[k] === v));
    if (byProps) return byProps;
    if (props["유형"]) return null;
    return this.rules
      .filter((r) => r.folder && file.path.startsWith(r.folder + "/"))
      .sort((a, b) => b.folder.length - a.folder.length)[0];
  }

  async onCreate(file) {
    if (!(file instanceof TFile) || file.extension !== "md" || file.stat.size > 1000) return;
    if (file.path.startsWith("Templates/")) return;
    await sleep(150);
    try {
      const now = split(await this.app.vault.read(file));
      if (now.body.trim()) return; // 내용이 있는 노트는 건드리지 않는다
      const rule = this.findRule(file, now.props);
      const tpl = rule && this.app.vault.getAbstractFileByPath(rule.template);
      if (!(tpl instanceof TFile)) return;
      const raw = (await this.app.vault.cachedRead(tpl))
        .replace(/\{\{title\}\}/g, () => file.basename)
        .replace(/\{\{date(?::([^}]+))?\}\}/g, (_, f) => moment().format(f || "YYYY-MM-DD"));
      const t = split(raw);
      await this.app.vault.process(file, (text) => {
        const cur = split(text);
        if (cur.body.trim()) return text;
        const props = { ...t.props, ...(rule.set || {}) };
        for (const [k, v] of Object.entries(cur.props)) if (!(k in props) || !empty(v)) props[k] = v;
        return "---\n" + stringifyYaml(props) + "---\n" + t.body;
      });
    } catch (e) {
      console.error("자동 템플릿", e);
      new Notice("템플릿을 넣지 못했습니다: " + file.basename);
    }
  }

  // 책·시험 카드는 이름으로 기록을 모으므로, 처음 제목을 붙일 때 속성도 맞춘다
  async onRename(file, oldPath) {
    if (!(file instanceof TFile) || file.extension !== "md") return;
    const old = oldPath.split("/").pop().replace(/\.md$/, "");
    if (!/^(무제|Untitled)( \d+)?$/.test(old) || old === file.basename) return;
    await sleep(300);
    await this.app.fileManager.processFrontMatter(file, (p) => {
      for (const k of ["책", "시험"]) if (p["유형"] === k && p[k] === old) p[k] = file.basename;
    });
  }
};
