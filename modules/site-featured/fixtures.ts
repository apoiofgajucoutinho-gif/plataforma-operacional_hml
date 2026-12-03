import type { FeaturedDraft } from "./model";

export function blankFeatured(now: string): FeaturedDraft {
  return { type: "campanha", cta2Label: "", cta2Url: "", indicators: [], clinical: false, note: "", name: "", eyebrow: "EM DESTAQUE", title: "", description: "", ctaLabel: "Saiba mais", ctaUrl: "/biblioteca/", startsAt: now, endsAt: new Date(Date.parse(now) + 14 * 86400000).toISOString(), priority: 10, theme: "teal", image: "", imageAlt: "", mediaAuthorized: false };
}
