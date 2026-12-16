import { LanguageDescription, LanguageSupport, StreamLanguage, type StreamParser } from "@codemirror/language";

/**
 * The languages a fenced code block is colored in: the Mac app's 14 grammars (Swift, JavaScript and
 * TypeScript, Python, Go, Rust, the JVM languages and C#, C and C++, Ruby, shell, SQL, YAML, JSON,
 * CSS, HTML and XML) under the same fence names, `yml`, `rs`, `c++` and the rest. Each loads the
 * first time a note uses it; until then, and for any other name, the code shows uncolored.
 */
const legacy = (load: () => Promise<StreamParser<unknown>>) => async () => new LanguageSupport(StreamLanguage.define(await load()));

const grammars: { name: string; alias: string[]; load: () => Promise<LanguageSupport> }[] = [
  { name: "Swift", alias: ["swift"], load: legacy(async () => (await import("@codemirror/legacy-modes/mode/swift")).swift) },
  { name: "JavaScript", alias: ["js", "javascript"], load: async () => (await import("@codemirror/lang-javascript")).javascript() },
  { name: "JSX", alias: ["jsx"], load: async () => (await import("@codemirror/lang-javascript")).javascript({ jsx: true }) },
  { name: "TypeScript", alias: ["ts", "typescript"], load: async () => (await import("@codemirror/lang-javascript")).javascript({ typescript: true }) },
  { name: "TSX", alias: ["tsx"], load: async () => (await import("@codemirror/lang-javascript")).javascript({ jsx: true, typescript: true }) },
  { name: "Python", alias: ["python", "py"], load: async () => (await import("@codemirror/lang-python")).python() },
  { name: "Go", alias: ["go", "golang"], load: async () => (await import("@codemirror/lang-go")).go() },
  { name: "Rust", alias: ["rust", "rs"], load: async () => (await import("@codemirror/lang-rust")).rust() },
  { name: "Java", alias: ["java"], load: async () => (await import("@codemirror/lang-java")).java() },
  { name: "Kotlin", alias: ["kotlin", "kt"], load: legacy(async () => (await import("@codemirror/legacy-modes/mode/clike")).kotlin) },
  { name: "Scala", alias: ["scala"], load: legacy(async () => (await import("@codemirror/legacy-modes/mode/clike")).scala) },
  { name: "C#", alias: ["cs", "csharp"], load: legacy(async () => (await import("@codemirror/legacy-modes/mode/clike")).csharp) },
  { name: "C++", alias: ["c", "cpp", "c++", "h"], load: async () => (await import("@codemirror/lang-cpp")).cpp() },
  { name: "Objective-C", alias: ["objc"], load: legacy(async () => (await import("@codemirror/legacy-modes/mode/clike")).objectiveC) },
  { name: "Ruby", alias: ["ruby", "rb"], load: legacy(async () => (await import("@codemirror/legacy-modes/mode/ruby")).ruby) },
  { name: "Shell", alias: ["sh", "bash", "zsh", "shell", "console"], load: legacy(async () => (await import("@codemirror/legacy-modes/mode/shell")).shell) },
  { name: "SQL", alias: ["sql"], load: async () => (await import("@codemirror/lang-sql")).sql() },
  { name: "YAML", alias: ["yaml", "yml"], load: async () => (await import("@codemirror/lang-yaml")).yaml() },
  { name: "JSON", alias: ["json"], load: async () => (await import("@codemirror/lang-json")).json() },
  { name: "CSS", alias: ["css"], load: async () => (await import("@codemirror/lang-css")).css() },
  { name: "SCSS", alias: ["scss"], load: async () => (await import("@codemirror/lang-sass")).sass() },
  { name: "HTML", alias: ["html", "vue"], load: async () => (await import("@codemirror/lang-html")).html() },
  { name: "XML", alias: ["xml", "svg"], load: async () => (await import("@codemirror/lang-xml")).xml() },
];

const byFenceName = new Map<string, LanguageDescription>();
for (const grammar of grammars) {
  const description = LanguageDescription.of(grammar);
  for (const alias of grammar.alias) byFenceName.set(alias, description);
}

/** The language for a fence's info string (```` ```yaml ````): its first word, any case. */
export function codeLanguage(info: string): LanguageDescription | null {
  return byFenceName.get(info.trim().split(/\s+/)[0]?.toLowerCase() ?? "") ?? null;
}
