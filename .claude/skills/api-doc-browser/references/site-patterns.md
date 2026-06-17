# Common API Documentation Site Patterns

## Swagger UI / OpenAPI

**Signs:** URL contains `/swagger`, `/api-docs`, page has "Swagger UI" branding, interactive "Try it out" buttons.

**Navigation:** All endpoints are usually on a single long page, grouped by tags. The sidebar lists tag groups. Scroll or search within the page rather than following links.

**Tip:** The page often loads API spec dynamically. If WebFetch returns sparse content, look for a link to the raw OpenAPI JSON/YAML spec URL (often at the top of the page) — fetching that gives you everything in structured form.

## Redoc

**Signs:** Clean three-panel layout, left sidebar with nested sections, URL may contain `/redoc`.

**Navigation:** Similar to Swagger — usually a single page with all endpoints. Sidebar sections map to API tags or resource groups.

## ReadTheDocs / Sphinx

**Signs:** URL contains `readthedocs.io` or `.rtfd.io`, "Built with Sphinx" footer, left sidebar with expandable sections.

**Navigation:** Multi-page structure. Sidebar links go to separate pages. Look for an "API Reference" section in the sidebar. Each page typically covers one module or resource group.

## GitBook

**Signs:** URL contains `gitbook.io` or custom domain with GitBook styling, left sidebar with page tree.

**Navigation:** Multi-page. Sidebar is the primary navigation. Pages are organized hierarchically. Look for "API Reference" or "Endpoints" in the sidebar.

## Docusaurus

**Signs:** URL contains `/docs/`, React-based site with top navbar and left sidebar, "Built with Docusaurus" footer.

**Navigation:** Multi-page. Sidebar categories map to doc sections. API docs are usually under a specific sidebar category.

## Slate / Shins

**Signs:** Three-column layout — nav on left, content in center, code examples on right. Single long page.

**Navigation:** Everything on one page. Left nav links are anchor links to sections within the page. Scroll-based navigation.

## Custom / Unknown

**Strategy when you can't identify the framework:**
1. Look for any sidebar, navbar, or table of contents
2. Look for links containing keywords: `api`, `reference`, `endpoints`, `resources`, `methods`
3. Look for a search feature URL
4. If the page is mostly marketing, look for "Documentation" or "API Reference" links
5. Check if there's a `/docs`, `/api`, or `/reference` path variant of the URL
