import type {Config} from '@docusaurus/types';
import type {Options, ThemeConfig} from '@docusaurus/preset-classic';
import {themes as prismThemes} from 'prism-react-renderer';

const config: Config = {
  title: 'Sellgent',
  tagline: '浏览器 Agent 的组件、设计与工程实践',
  favicon: 'img/favicon.svg',
  url: process.env.DOCS_URL ?? 'https://smallcjy.github.io',
  baseUrl: process.env.DOCS_BASE_URL ?? '/sellgent/',
  organizationName: 'smallcjy',
  projectName: 'sellgent',
  trailingSlash: true,
  onBrokenLinks: 'throw',
  markdown: {
    mermaid: true,
    hooks: {onBrokenMarkdownLinks: 'throw'},
  },
  i18n: {defaultLocale: 'zh-Hans', locales: ['zh-Hans']},
  themes: ['@docusaurus/theme-mermaid'],
  presets: [['classic', {
    docs: {
      sidebarPath: './sidebars.ts',
      editUrl: 'https://github.com/smallcjy/sellgent/edit/main/website/',
      showLastUpdateTime: false,
      showLastUpdateAuthor: false,
    },
    blog: false,
    theme: {customCss: './src/css/custom.css'},
  } satisfies Options]],
  themeConfig: {
    image: 'img/social-card.svg',
    navbar: {
      title: 'Sellgent / Docs',
      logo: {alt: 'Sellgent', src: 'img/favicon.svg'},
      items: [
        {to: '/docs/getting-started/quickstart', label: '开始使用', position: 'left'},
        {to: '/docs/architecture/overview', label: '组件架构', position: 'left'},
        {to: '/docs/agent-harness/overview', label: 'Harness 工程', position: 'left'},
        {to: '/docs/designs/overview', label: '设计与记录', position: 'left'},
        {href: 'https://github.com/smallcjy/sellgent', label: 'GitHub', position: 'right'},
      ],
    },
    footer: {
      style: 'dark',
      links: [
        {title: '产品', items: [
          {label: '快速上手', to: '/docs/getting-started/quickstart'},
          {label: '架构总览', to: '/docs/architecture/overview'},
        ]},
        {title: '工程', items: [
          {label: 'Agent Harness', to: '/docs/agent-harness/overview'},
          {label: '参与贡献', to: '/docs/developer-guide/contributing'},
        ]},
        {title: '开放资料', items: [
          {label: '源码', href: 'https://github.com/smallcjy/sellgent'},
          {label: 'LLM 文档索引', href: 'pathname:///llms.txt'},
          {label: '源码映射', href: 'pathname:///source-map.json'},
        ]},
      ],
      copyright: 'Sellgent community · 文档描述当前实现，不替代运行时验证。',
    },
    prism: {
      theme: prismThemes.github,
      darkTheme: prismThemes.dracula,
      additionalLanguages: ['bash', 'json', 'typescript'],
    },
    colorMode: {respectPrefersColorScheme: true},
  } satisfies ThemeConfig,
};
export default config;
