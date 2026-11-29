// ============================================================
// SEO: one place for every public page's title, description and
// structured data (schema.org JSON-LD). Read by <Seo /> on every
// route change and baked into static HTML by scripts/prerender.mjs.
// Keep these factual – search engines and AI assistants quote them.
// ============================================================
import { SITE, SOCIAL_LINKS, BOARDS } from "./data/site";

export const SITE_URL = "https://siloraacademy.com";
export const OG_IMAGE = "https://res.cloudinary.com/dnmvriw3e/image/upload/f_auto,q_auto,w_1200/v1761212329/Home_top_r0v709.png";

export const SUBJECTS = ["Mathematics", "Physics", "Chemistry", "Biology", "English & Grammar", "Computer Science", "Social Studies"];
export const GRADES = "Grades 1–12";

// Visible on the home page AND published as FAQPage structured data
export const FAQS = [
  {
    q: "What is Silora Academy?",
    a: `Silora Academy is an online tutoring academy for school students in ${GRADES}. Expert tutors teach live one-on-one and small-group classes, and every student gets the Silora learning portal with class links, recordings, study materials, attendance and progress updates.`,
  },
  {
    q: "Which boards and curricula do you teach?",
    a: `We teach ${BOARDS.slice(0, -1).join(", ")} and ${BOARDS[BOARDS.length - 1]} students, and coach for board exams.`,
  },
  {
    q: "Which subjects can my child learn?",
    a: `${SUBJECTS.slice(0, -1).join(", ")} and ${SUBJECTS[SUBJECTS.length - 1]}, plus homework help, doubt clearing and exam preparation.`,
  },
  {
    q: "Are classes one-on-one or in groups?",
    a: "Both. One-on-one classes are planned around one student's pace and goals; small-group classes add discussion and peer learning. Each subject is taught by a dedicated subject tutor.",
  },
  {
    q: "Can students outside India join?",
    a: "Yes. All classes are live online, so students can join from anywhere in the world, with tutors available across time zones.",
  },
  {
    q: "Is there a free demo class?",
    a: "Yes. Fill in a short form with your grade, board and subjects – it takes less than a minute. We match you with a subject expert and you try a class before you commit.",
  },
  {
    q: "How do parents follow their child's progress?",
    a: "The student's portal login is shared with parents. It shows upcoming classes, attendance, lesson progress, class recordings and materials, and sends class reminders and announcements.",
  },
  {
    q: "How can I contact Silora Academy?",
    a: `Call or WhatsApp ${SITE.phone}, or email ${SITE.email}.`,
  },
];

const ORG_ID = `${SITE_URL}/#organization`;

export const organizationLd = {
  "@context": "https://schema.org",
  "@type": "EducationalOrganization",
  "@id": ORG_ID,
  name: SITE.name,
  alternateName: ["Silora", "Silora Academy Online Tutoring"],
  slogan: SITE.motto,
  url: `${SITE_URL}/`,
  logo: SITE.logo,
  image: OG_IMAGE,
  description: `Online tutoring academy offering live one-on-one and small-group classes for ${GRADES} across ${BOARDS.join(", ")}.`,
  email: SITE.email,
  telephone: "+91-9606840892",
  founder: { "@type": "Person", name: "Sameeha", jobTitle: "Founder & CEO" },
  address: { "@type": "PostalAddress", addressCountry: "IN" },
  areaServed: [{ "@type": "Country", name: "India" }, { "@type": "Place", name: "Worldwide (online)" }],
  knowsAbout: [...SUBJECTS, ...BOARDS.map((b) => `${b} curriculum`), "Online tutoring", "Exam preparation", "Homework help"],
  sameAs: [SOCIAL_LINKS.facebook, SOCIAL_LINKS.instagram, SOCIAL_LINKS.telegram],
  contactPoint: {
    "@type": "ContactPoint",
    telephone: "+91-9606840892",
    email: SITE.email,
    contactType: "customer service",
    availableLanguage: ["English", "Hindi"],
    areaServed: "Worldwide",
  },
  hasOfferCatalog: {
    "@type": "OfferCatalog",
    name: "Online tutoring",
    itemListElement: BOARDS.map((b) => ({
      "@type": "Offer",
      itemOffered: {
        "@type": "Course",
        name: `${b} online tutoring`,
        description: `Live online tutoring for ${b} students (${GRADES}) in ${SUBJECTS.join(", ")}.`,
        provider: { "@id": ORG_ID },
      },
    })),
  },
};

const websiteLd = {
  "@context": "https://schema.org",
  "@type": "WebSite",
  "@id": `${SITE_URL}/#website`,
  name: SITE.name,
  url: `${SITE_URL}/`,
  publisher: { "@id": ORG_ID },
  inLanguage: "en",
};

const faqLd = {
  "@context": "https://schema.org",
  "@type": "FAQPage",
  mainEntity: FAQS.map((f) => ({ "@type": "Question", name: f.q, acceptedAnswer: { "@type": "Answer", text: f.a } })),
};

const crumbs = (name, path) => ({
  "@context": "https://schema.org",
  "@type": "BreadcrumbList",
  itemListElement: [
    { "@type": "ListItem", position: 1, name: "Home", item: `${SITE_URL}/` },
    { "@type": "ListItem", position: 2, name, item: `${SITE_URL}${path}` },
  ],
});

const serviceLd = {
  "@context": "https://schema.org",
  "@type": "Service",
  serviceType: "Online tutoring",
  provider: { "@id": ORG_ID },
  areaServed: "Worldwide",
  audience: { "@type": "EducationalAudience", educationalRole: "student" },
  hasOfferCatalog: {
    "@type": "OfferCatalog",
    name: "Tutoring services",
    itemListElement: ["One-on-one tutoring", "Small-group classes", "Board exam preparation", "Homework help", "Doubt clearing", "Language and communication courses", "Career guidance and counselling"].map((name) => ({
      "@type": "Offer",
      itemOffered: { "@type": "Service", name },
    })),
  },
};

/** Public pages. Anything not listed (and all of /portal) is kept out of search results. */
export const PAGES = {
  "/": {
    title: "Silora Academy | Online Tutoring for CBSE, ICSE, IGCSE & IB",
    description: `Personalised one-on-one and small-group online tutoring for ${GRADES} – CBSE, ICSE, IGCSE, IB, Cambridge, A-Level and State Board. Expert tutors. Book a free demo class.`,
    ld: [organizationLd, websiteLd, faqLd],
  },
  "/about": {
    title: "About Silora Academy | Our Mission, Team & Teaching Approach",
    description: "Meet the Silora Academy team and learn how we teach: personalised learning paths, interactive live classes and mentorship for students of every board.",
    ld: [crumbs("About", "/about")],
  },
  "/services": {
    title: "Online Tutoring Services: 1-on-1, Group & Exam Prep | Silora Academy",
    description: "One-on-one tutoring, small-group classes, board exam coaching, homework help, language courses and career guidance – live online with expert tutors.",
    ld: [serviceLd, crumbs("Services", "/services")],
  },
  "/contact": {
    title: "Contact Silora Academy | Call, WhatsApp or Email",
    description: `Questions about online tutoring? Call or WhatsApp ${SITE.phone} or email ${SITE.email}. We reply quickly and can book your free demo class.`,
    ld: [crumbs("Contact", "/contact")],
  },
  "/book-demo": {
    title: "Book a Free Demo Class | Silora Academy Online Tutoring",
    description: "Tell us your grade, board and subjects in under a minute. We match you with a subject expert for a free online demo class – no commitment.",
    ld: [crumbs("Book a free demo", "/book-demo")],
  },
  "/join-tutor": {
    title: "Become an Online Tutor | Join Silora Academy",
    description: "Teach students across CBSE, ICSE, IGCSE, IB and more from home. Apply to join Silora Academy's team of online tutors.",
    ld: [crumbs("Join as a tutor", "/join-tutor")],
  },
};

export const NOT_FOUND = { title: "Page not found | Silora Academy", description: "This page doesn't exist. Visit Silora Academy's home page for online tutoring.", noindex: true };
export const PORTAL = { title: "Silora Academy Portal", description: "Sign in to the Silora Academy learning portal.", noindex: true };
