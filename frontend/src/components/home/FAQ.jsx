import React from "react";
import { Plus } from "lucide-react";
import { Section, SplitHeading } from "../ui/Section";
import { FAQS } from "../../seo";

// ============================================================
// FAQ – the same questions are published as FAQPage structured data
// (src/seo.js), so search engines and AI assistants can quote them.
// Native <details> keeps every answer in the HTML even when closed.
// ============================================================

const FAQ = () => (
  <Section id="faq" tone="white" className="scroll-mt-16">
    <SplitHeading
      eyebrow="FAQ"
      title="Questions parents ask us"
      subtitle="Everything you need to know about learning online with Silora Academy."
    />
    <div className="mx-auto mt-10 max-w-4xl divide-y divide-line rounded-3xl border border-line bg-white lg:mt-14">
      {FAQS.map((f, i) => (
        <details key={f.q} className="group px-5 py-1 sm:px-7" open={i === 0}>
          <summary className="flex cursor-pointer list-none items-center justify-between gap-4 py-4 text-left text-base font-semibold text-navy sm:text-lg [&::-webkit-details-marker]:hidden">
            <h3>{f.q}</h3>
            <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-surface text-navy transition group-open:rotate-45">
              <Plus className="h-4 w-4" />
            </span>
          </summary>
          <p className="pb-5 pr-10 text-sm leading-relaxed text-muted sm:text-base">{f.a}</p>
        </details>
      ))}
    </div>
  </Section>
);

export default FAQ;
