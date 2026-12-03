// Private UI/test model. This is NOT an R2/publication contract or an articles v1 payload.
export type FeaturedRole = "ADMIN" | "ESPECIALISTA" | "SUPORTE";
export const campaignTypes: Record<string, string> = { "aula-ao-vivo": "Aula ao vivo", evento: "Evento", "abertura-turma": "Abertura de turma", lancamento: "Lançamento", campanha: "Campanha", "black-friday": "Black Friday" };
export type FeaturedDraft = { type?: string; cta2Label?: string; cta2Url?: string; indicators?: string[]; clinical?: boolean; note?: string; name: string; eyebrow: string; title: string; description: string; ctaLabel: string; ctaUrl: string; startsAt: string; endsAt: string; priority: number; theme: "teal" | "sand" | "clay"; image: string; imageAlt: string; mediaAuthorized: boolean };
export type FeaturedRevision = { number: number; content: FeaturedDraft; hash: string; status: "draft" | "review" | "approved"; createdAt: string; reviewedAt?: string; approvedAt?: string; approvedBy?: string };
export type FeaturedDelivery = { simulated: boolean; revision: number; hash: string; status: "confirmed" | "paused"; at: string };
export type FeaturedCampaign = { id: string; version: number; revisions: FeaturedRevision[]; delivery: FeaturedDelivery | null; pending?: { kind: "publish" | "pause" | "resume"; revision: number; hash: string; at: string }; history: Array<{ at: string; actor: string; label: string; revision: number }> };
export type FeaturedState = { schemaVersion: 1; synthetic: true; clock?: string; observation?: { id: string | null; at: string }; campaigns: FeaturedCampaign[] };
export type FeaturedAction = "save" | "review" | "approve" | "simulate-publish" | "simulate-pause" | "simulate-resume" | "request-publish" | "request-pause" | "request-resume" | "simulate-clock" | "simulate-observe";
export class FeaturedError extends Error { constructor(message: string, public readonly status = 422) { super(message); } }
export const canEditFeatured = (role: string) => role === "ADMIN" || role === "ESPECIALISTA";
export const currentRevision = (campaign: FeaturedCampaign) => campaign.revisions[campaign.revisions.length - 1];
export function displayedRevision(campaign: FeaturedCampaign) { return campaign.revisions.find(r => r.number === campaign.delivery?.revision) ?? currentRevision(campaign); }
export function localDateInput(iso: string) {
  if (!Number.isFinite(Date.parse(iso))) return "";
  const parts = new Intl.DateTimeFormat("sv-SE", { timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date(iso));
  const v = (key: string) => parts.find(p => p.type === key)?.value;
  return `${v("year")}-${v("month")}-${v("day")}T${v("hour")}:${v("minute")}`;
}
export function localDateToISO(local: string) {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(local)) throw new FeaturedError("Informe uma data e horário válidos.");
  const desired = Date.parse(local + ":00Z"); if (!Number.isFinite(desired)) throw new FeaturedError("Informe uma data e horário válidos."); let instant = desired;
  for (let n = 0; n < 3; n++) instant += desired - Date.parse(localDateInput(new Date(instant).toISOString()) + ":00Z");
  const iso = new Date(instant).toISOString(); if (localDateInput(iso) !== local) throw new FeaturedError("Este horário não existe no fuso de São Paulo."); return iso;
}
export function dateLabel(iso: string) { return new Intl.DateTimeFormat("pt-BR", { timeZone: "America/Sao_Paulo", day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }).format(new Date(iso)); }
export function normalizeFeatured(value: unknown): FeaturedDraft {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new FeaturedError("Confira os campos da campanha.");
  const input = value as Record<string, unknown>;
  const strings = { name: 120, eyebrow: 80, title: 180, description: 1200, ctaLabel: 60, ctaUrl: 1200, startsAt: 40, endsAt: 40, image: 720000, imageAlt: 240 };
  const allowed = [...Object.keys(strings), "priority", "theme", "mediaAuthorized", "type", "cta2Label", "cta2Url", "indicators", "clinical", "note"];
  if (Object.keys(input).some(key => !allowed.includes(key))) throw new FeaturedError("Campo não permitido.");
  const result = {} as FeaturedDraft;
  for (const [field, max] of Object.entries(strings)) {
    if (typeof input[field] !== "string" || String(input[field]).length > max) throw new FeaturedError("Campo inválido: " + field);
    (result as unknown as Record<string, unknown>)[field] = String(input[field]).trim();
  }
  if (!result.name || !result.title) throw new FeaturedError("Preencha o nome interno e o título.");
  if (![result.startsAt, result.endsAt].every(value => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value) || Date.parse(result.endsAt) <= Date.parse(result.startsAt)) throw new FeaturedError("O fim da vigência deve ser posterior ao início.");
  if (!Number.isInteger(input.priority) || Number(input.priority) < 0 || Number(input.priority) > 1000) throw new FeaturedError("Use uma prioridade de 0 a 1000 nesta homologação local.");
  if (!["teal", "sand", "clay"].includes(String(input.theme))) throw new FeaturedError("Selecione uma apresentação válida.");
  if (typeof input.mediaAuthorized !== "boolean") throw new FeaturedError("Confira os direitos da mídia.");
  for (const key of ["cta2Label", "cta2Url", "note"] as const) {
    const max = key === "note" ? 2000 : key === "cta2Label" ? 44 : 1024;
    if (input[key] !== undefined && (typeof input[key] !== "string" || String(input[key]).length > max)) throw new FeaturedError("Campo inválido: " + key);
    if (input[key] !== undefined) result[key] = String(input[key]).trim();
  }
  if (input.type !== undefined) { if (!campaignTypes[String(input.type)]) throw new FeaturedError("Tipo de campanha inválido."); result.type = String(input.type); }
  if (input.clinical !== undefined) { if (typeof input.clinical !== "boolean") throw new FeaturedError("Sinalização clínica inválida."); result.clinical = input.clinical; }
  if (input.indicators !== undefined) { if (!Array.isArray(input.indicators) || input.indicators.length > 3 || input.indicators.some(v => typeof v !== "string" || v.length > 64)) throw new FeaturedError("Use até três indicadores de 64 caracteres."); result.indicators = input.indicators.map(v => v.trim()).filter(Boolean); }
  for (const destination of [result.ctaUrl, result.cta2Url]) if (destination) { try { if (/^\/(?!\/)/.test(destination) || /^#[a-zA-Z0-9_-]+$/.test(destination)) { if (/[\\\x00-\x20]/.test(destination)) throw new Error(); } else { const url = new URL(destination); if (url.protocol !== "https:" || url.username || url.password || url.port) throw new Error(); } } catch { throw new FeaturedError("Use um destino local ou HTTPS sem credenciais e sem porta."); } }
  if (Boolean(result.cta2Label) !== Boolean(result.cta2Url)) throw new FeaturedError("Preencha o texto e o destino do segundo botão.");
  if (result.image && result.image !== "/featured-local/capa-audiologia.webp" && !/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+=*$/.test(result.image)) throw new FeaturedError("Use somente imagem local PNG, JPEG ou WebP.");
  result.priority = Number(input.priority); result.theme = input.theme as FeaturedDraft["theme"]; result.mediaAuthorized = input.mediaAuthorized;
  return result;
}
export function approvalIssues(draft: FeaturedDraft, now: string) {
  const issues = [];
  if (!draft.description) issues.push("Inclua a descrição da campanha.");
  if (!draft.ctaLabel || !draft.ctaUrl) issues.push("Preencha o texto e o endereço do botão.");
  if (draft.image && (!draft.imageAlt || !draft.mediaAuthorized)) issues.push("Informe o texto alternativo e confirme os direitos da imagem.");
  if (Date.parse(draft.endsAt) <= Date.parse(now)) issues.push("A vigência já terminou. Crie uma nova revisão para programar outra data.");
  return issues;
}
export function exposure(campaign: FeaturedCampaign, now: string) {
  if (!campaign.delivery) return "unpublished";
  const draft = displayedRevision(campaign).content;
  if (Date.parse(now) >= Date.parse(draft.endsAt)) return "expired";
  if (campaign.delivery.status === "paused") return "paused";
  if (Date.parse(now) < Date.parse(draft.startsAt)) return "scheduled";
  return "eligible";
}
export const exposureLabels: Record<string, string> = { unpublished: "Não entregue", expired: "Vigência encerrada", paused: "Pausada · simulação", scheduled: "Programada · simulação", eligible: "Em vigência · simulação" };
export function selectedCampaign(state: FeaturedState, now: string) {
  const active = state.campaigns.filter(c => exposure(c, now) === "eligible").sort((a, b) => displayedRevision(b).content.priority - displayedRevision(a).content.priority);
  // The V4 tie-break contract is not imported yet. Never pretend a local tie is a public decision.
  return { campaign: active[0] && (!active[1] || displayedRevision(active[0]).content.priority !== displayedRevision(active[1]).content.priority) ? active[0] : null, tied: active.length > 1 && displayedRevision(active[0]).content.priority === displayedRevision(active[1]).content.priority };
}

// Observations and deterministic clock belong only to this synthetic UI, never to v1 delivery proofs.
export function observedExposure(state: FeaturedState, campaign: FeaturedCampaign, now: string) {
  const code = exposure(campaign, now);
  if (code !== "eligible") return ({ unpublished: "Sem observação", expired: "Expirada", paused: "Retirada confirmada", scheduled: "Agendada" } as Record<string,string>)[code];
  if (!state.observation || state.observation.at !== now) return "Observação pendente";
  return state.observation.id === campaign.id ? "Selecionada" : "Fora da seleção";
}
