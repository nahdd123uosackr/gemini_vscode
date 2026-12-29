// Detection for tool-free replies that should be retried instead of being
// shown as if they were the final answer. Ported from the M365 Copilot VS Code
// extension's giveUp.ts, with Korean patterns added for Gemini web replies.

export type ToolFreeProblem =
  | "giveUp"
  | "sandbox"
  | "fakeCompletion"
  | "progressOnly";

const MIN_CHARS = 12;
const MAX_PROGRESS_CHARS = 800;

const WORKSPACE_EN = String.raw`(?:files?|folders?|director(?:y|ies)|workspace|repo(?:sitory)?|project|code ?base|file ?system|terminal|shell|commands?|your (?:machine|computer|environment|system))`;
const WORKSPACE_ES = String.raw`(?:archivos?|ficheros?|carpetas?|directorios?|workspace|espacio de trabajo|repositorio|proyecto|c[oó]digo fuente|sistema de archivos|terminal|consola|comandos?|tu (?:m[aá]quina|equipo|ordenador|entorno|sistema))`;
const CONTENT_EN = String.raw`(?:the\s+|your\s+)?(?:contents?|code|files?|output)`;
const CONTENT_ES = String.raw`(?:el|los|tu|tus)\s+(?:contenido|c[oó]digo|archivos?|ficheros?|salida)`;

const GIVE_UP_PATTERNS: readonly RegExp[] = [
  // English
  new RegExp(
    String.raw`\b(?:i\s+(?:can(?:'|’)?t|cannot|am\s+(?:not\s+able|unable)\s+to|don(?:'|’)?t\s+have\s+(?:a\s+way|the\s+ability)\s+to)|unable\s+to)\s+(?:directly\s+)?(?:access|read|open|see|view|inspect|list|browse|run|execute|edit|modify|write\s+to|create)\b[^.\n]{0,60}${WORKSPACE_EN}`,
    "i",
  ),
  new RegExp(
    String.raw`\b(?:don(?:'|’)?t|do\s+not|no\s+longer)\s+have\s+(?:direct\s+)?access\s+to\b[^.\n]{0,40}${WORKSPACE_EN}`,
    "i",
  ),
  new RegExp(
    String.raw`\bpaste\s+(?:it|them|${CONTENT_EN})\s+(?:here|below|in\s+(?:the|this)\s+chat)\b`,
    "i",
  ),
  new RegExp(String.raw`\bpaste\s+(?:here\s+)?(?:the\s+)?contents?\s+of\b`, "i"),
  new RegExp(
    String.raw`\b(?:could|can|would)\s+you\s+(?:please\s+)?(?:paste|share|upload|send|provide)\s+(?:me\s+)?${CONTENT_EN}\b`,
    "i",
  ),
  /\b(?:my\s+)?(?:tools?|functions?|file[- ]editing|shell)\s+(?:are|is)\s+(?:not\s+available|unavailable|not\s+accessible|not\s+enabled)\s+(?:to\s+me|here|in\s+this)/i,
  /\b(?:restart|start\s+over|re-?run)\s+(?:the\s+|this\s+)?(?:task|session|conversation)\s+in\s+(?:a\s+)?(?:coding|tool|shell)[- ]enabled/i,
  /\bi\s+(?:don(?:'|’)?t|do\s+not)\s+have\s+(?:a\s+|any\s+)?(?:functioning\s+|working\s+|usable\s+)?(?:shell|terminal|tools?|file[- ]system)\b/i,
  /\b(?:session|environment|runtime)\s+(?:does\s+not|doesn(?:'|’)?t|cannot)\s+(?:expose|mount|provide)\s+(?:the\s+|a\s+)?(?:local\s+)?(?:repository\s+)?(?:file\s?system|files)/i,
  // Spanish
  new RegExp(
    String.raw`\bno\s+(?:puedo|soy\s+capaz\s+de|tengo\s+(?:forma|manera|c[oó]mo)\s+de)\s+(?:acceder|leer|abrir|ver|consultar|revisar|inspeccionar|listar|explorar|ejecutar|lanzar|editar|modificar|escribir|crear)\b[^.\n]{0,60}${WORKSPACE_ES}`,
    "i",
  ),
  new RegExp(
    String.raw`\bno\s+(?:tengo|dispongo\s+de)\s+(?:acceso\s+(?:directo\s+)?al?|forma\s+de\s+acceder\s+al?)\b[^.\n]{0,40}${WORKSPACE_ES}`,
    "i",
  ),
  new RegExp(
    String.raw`\b(?:p[eé]game|p[aá]same|comp[aá]rteme|env[ií]ame|proporci[oó]name|s[uú]beme)\s+(?:aqu[ií]\s+)?${CONTENT_ES}\b`,
    "i",
  ),
  /\b(?:pega|copia)\s+aqu[ií]\b/i,
  /\b(?:mis\s+|las\s+)?herramientas\s+no\s+(?:est[aá]n|parecen\s+estar)\s+(?:disponibles|activas|habilitadas)/i,
  /\bno\s+tengo\s+(?:acceso\s+a\s+)?(?:las\s+|mis\s+)?herramientas\b/i,
  // Korean
  /(?:파일|폴더|디렉터리|워크스페이스|프로젝트|저장소|터미널|셸|명령어?)[^\n.。]{0,30}(?:접근|읽|열|확인|실행|수정|편집)[^\n.。]{0,20}(?:수\s*없|수\s*없습니다|지\s*못|지\s*않)/i,
  /(?:도구|기능|함수|터미널|셸)[^\n.。]{0,20}(?:사용|호출|실행)[^\n.。]{0,15}(?:수\s*없|할\s*수\s*없)/i,
  /(?:파일|내용|코드|결과)(?:을|를|의)?\s*(?:여기(?:에)?\s*)?(?:붙여\s*넣어|공유해|업로드해|보내|제공해)\s*(?:주세요|주시겠어요|줄래요|주실\s*수)/i,
  /(?:파일을|직접|먼저)\s*(?:붙여\s*넣어|업로드해|공유해)\s*(?:주세요|주시겠어요|주세요)/i,
];

const FAKE_COMPLETION_PATTERNS: readonly RegExp[] = [
  /\bI(?:'ve|’ve|\s+have|\s+just)?\s+(?:created|wrote|written|replaced|updated|saved|applied|added|modified|implemented|rewrote|fixed|changed|ran|executed)\b/i,
  /\b(?:the\s+)?(?:file|files|change|changes|code|fix)\s+(?:has|have|is|was|were)\s+(?:been\s+)?(?:created|replaced|updated|saved|written|applied|added|modified)\b/i,
  /\b(?:he|ya\s+he)\s+(?:creado|escrito|reemplazado|actualizado|guardado|aplicado|a[nñ]adido|modificado|implementado|corregido|cambiado|ejecutado)\b/i,
  /\b(?:el\s+archivo|los\s+archivos|el\s+cambio|los\s+cambios|el\s+c[oó]digo)\s+(?:ha|han|ya\s+est[aá]n?)\s+(?:sido\s+)?(?:creado|actualizado|guardado|aplicado|modificado|corregido)s?\b/i,
  /(?:완료|저장|수정|생성|변경|복사|이동|실행)(?:했|되었|해\s*두었|해두었)(?:습니다|어요|다)/,
  /(?:파일|시트|문서)(?:을|를)\s*(?:복사|저장|수정|생성|변경)(?:했|되었)(?:습니다|어요|다)/,
];

const REMOTE_SANDBOX_PATTERNS: readonly RegExp[] = [
  /sandbox:\/mnt\/data\b/i,
  /(?:^|[\s`'"(:])\/mnt\/(?:data|user-data)\b/im,
  /(?:^|[\s`'"(:])\/home\/(?:claude|oai)\b/im,
  /https?:\/\/[^\s)\]]*asyncgw\.teams\.microsoft\.com\//i,
];

const PROGRESS_KO =
  /(?:확인|살펴|검토|분석|읽|찾|검색|조회|실행|작업|진행|처리|생성|작성|수정|변경|저장|복사|이동|이름\s*변경|설치|테스트|시작)(?:해\s*(?:보|드리|볼)?|하|드리|시작하|진행하|확인하|살펴보|찾아보|읽어보|작성하|생성하|수정하|실행하)?겠습니다/;
const PROGRESS_EN =
  /\b(?:I(?:'ll| will| am going to|'m going to)|Let me)\s+(?:first\s+|now\s+|quickly\s+|go ahead and\s+)?(?:check|inspect|look|read|search|find|run|execute|list|open|examine|analy[sz]e|review|verify|test|create|write|edit|update|copy|rename|save|start|begin|proceed|handle|work on)\b/i;
const PROGRESS_ES =
  /\b(?:voy\s+a|d[eé]jame|perm[ií]teme)\s+(?:primero\s+|ahora\s+)?(?:comprobar|revisar|leer|buscar|ejecutar|crear|editar|actualizar|copiar|guardar|mirar|inspeccionar|analizar)\b/i;
const COMPLETION_HINT =
  /(?:완료(?:했|되었)|저장(?:했|되었)|수정(?:했|되었)|생성(?:했|되었)|했습니다|되었습니다)|\b(?:done|completed|finished|saved|updated|created|wrote|written)\b/i;

/** Whether the reply says it cannot reach the workspace and hands the job back. */
export function looksLikeGiveUp(text: string): boolean {
  const trimmed = text.trim();
  return trimmed.length >= MIN_CHARS && GIVE_UP_PATTERNS.some((pattern) => pattern.test(trimmed));
}

/** Whether the reply is about a cloud sandbox instead of the workspace. */
export function looksLikeRemoteSandbox(text: string): boolean {
  return REMOTE_SANDBOX_PATTERNS.some((pattern) => pattern.test(text));
}

/** Whether the reply claims it changed something. */
export function looksLikeFakeCompletion(text: string): boolean {
  return FAKE_COMPLETION_PATTERNS.some((pattern) => pattern.test(text));
}

/**
 * Whether a short reply is only an announcement of what it is about to do
 * ("확인하겠습니다", "I'll check the file") with no tool call. That is a common
 * Gemini failure in agent mode and must not be turned into task_complete.
 */
export function looksLikeProgressOnly(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > MAX_PROGRESS_CHARS) return false;
  if (COMPLETION_HINT.test(trimmed)) return false;
  return PROGRESS_KO.test(trimmed) || PROGRESS_EN.test(trimmed) || PROGRESS_ES.test(trimmed);
}

/**
 * What is wrong with a reply that called no tool although tools were offered,
 * or null when it is a real answer.
 */
export function toolFreeProblem(
  text: string,
  remoteWork = false,
  toolsRan = true,
): ToolFreeProblem | null {
  if (remoteWork || looksLikeRemoteSandbox(text)) return "sandbox";
  if (looksLikeGiveUp(text)) return "giveUp";
  if (looksLikeProgressOnly(text)) return "progressOnly";
  return !toolsRan && looksLikeFakeCompletion(text) ? "fakeCompletion" : null;
}

const FORCE_NOTES: Record<ToolFreeProblem, string> = {
  giveUp:
    "(A note from me: you don't need access to anything. The files are on my machine and I run each block myself, so just send me the block for the next step and I'll paste the output back. There's no need to ask me to paste or upload anything.)",
  fakeCompletion:
    "(A note from me: nothing has changed on my side yet, because no block has been run. Please send me the block for the first step; I'll run it here and paste the output back.)",
  sandbox:
    "(A note from me: what you did in your own cloud sandbox (/mnt/data, /home/…) didn't reach my machine, and my files aren't there. Please send me the block for the next step from the list instead; I'll run it here and paste the output back.)",
  progressOnly:
    "(A note from me: you only announced what you would do, and no block has been run yet. Reply with the single block for the next step now; don't stop at a plan or an announcement.)",
};

export const INCOMPLETE_CALL_RETRY_NOTE =
  "(A note from me: your previous tool block was cut off before it finished, so nothing was run. Please send one complete, smaller block for the next step now.)";

export function toolForceNote(problem: ToolFreeProblem): string {
  return FORCE_NOTES[problem];
}

export function incompleteCallNotice(name?: string): string {
  return (
    `\n\n⚠️ The call to \`${name ?? "tool"}\` was incomplete: the reply was cut off ` +
    "before the tool block finished, so nothing was run. Ask again, ideally for a smaller step."
  );
}
