import React from "react";
import { Link } from "react-router-dom";
import { ArrowRight } from "lucide-react";
import { Container } from "../components/ui/Section";
import { btn } from "../components/ui/styles";

// Unknown addresses: a real "not found" page (kept out of search results by <Seo />)
const NotFound = () => (
  <Container className="flex min-h-[60vh] flex-col items-center justify-center py-20 text-center">
    <p className="text-sm font-semibold uppercase tracking-[0.12em] text-muted">404</p>
    <h1 className="mt-3 text-3xl font-bold text-navy sm:text-4xl">This page doesn't exist</h1>
    <p className="mt-4 max-w-md text-muted">The link may be old or mistyped. Here are some places to start instead.</p>
    <div className="mt-8 flex flex-col gap-3 sm:flex-row">
      <Link to="/" className={btn("primary", "lg")}>
        Go to the home page <ArrowRight className="h-4 w-4" />
      </Link>
      <Link to="/book-demo" className={btn("outline", "lg")}>
        Book a free demo
      </Link>
    </div>
  </Container>
);

export default NotFound;
