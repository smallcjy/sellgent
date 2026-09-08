import Link from '@docusaurus/Link';
import Layout from '@theme/Layout';
import useBaseUrl from '@docusaurus/useBaseUrl';

const paths = [
  {number: '01', title: '运行 Sellgent', text: '安装、配置模型，完成第一个只读浏览器任务。', to: '/docs/getting-started/quickstart', action: '快速上手'},
  {number: '02', title: '理解组件', text: '从执行通道到决策内核，沿一次真实执行理解组件边界。', to: '/docs/architecture/overview', action: '浏览组件架构'},
  {number: '03', title: '学习 Harness 工程', text: '上下文、工具协议、授权、恢复与证据：让 Agent 可靠运行的工程层。', to: '/docs/agent-harness/overview', action: '探索工程主题'},
  {number: '04', title: '参与设计', text: '区分已实现行为、设计目标与实验结论，记录可验证的取舍。', to: '/docs/designs/overview', action: '阅读设计记录'},
];

export default function Home() {
  const sourceMap = useBaseUrl('/source-map.json');
  return (
    <Layout title="开发者文档" description="Sellgent 浏览器 Agent 的组件架构、Agent Harness 工程实践与开发者指南。">
      <main className="docs-home">
        <header className="home-intro">
          <p className="eyebrow">SELLGENT ENGINEERING</p>
          <h1>理解一个 Agent，<br />从它如何执行开始。</h1>
          <p className="home-lead">Sellgent 是一个受治理的浏览器 Agent：观察页面、选择动作、经过授权执行，并验证结果。这里记录它的组件、设计取舍与 Harness 工程实践。</p>
          <div className="home-actions">
            <Link className="button button--primary button--lg" to="/docs/getting-started/quickstart">开始使用 →</Link>
            <Link className="button button--secondary button--lg" to="/docs/architecture/overview">理解执行链路</Link>
          </div>
          <div className="home-status"><span className="status-dot" />当前阶段：本地 CLI · 浏览器执行 · 人工授权</div>
        </header>
        <section aria-labelledby="reading-paths" className="reading-section">
          <div className="section-heading"><h2 id="reading-paths">选择你的阅读路径</h2><p>先找到问题，再深入源码。</p></div>
          <div className="path-grid">{paths.map(path => (
            <Link className="path-card" key={path.number} to={path.to}>
              <span className="path-number">{path.number}</span>
              <h3>{path.title}</h3><p>{path.text}</p>
              <span className="path-action">{path.action} <span aria-hidden="true">↗</span></span>
            </Link>
          ))}</div>
        </section>
        <section className="evidence-strip" aria-labelledby="evidence-title">
          <div><p className="eyebrow">DOCS AS ENGINEERING</p><h2 id="evidence-title">每个结论，都有边界。</h2></div>
          <div><p>组件文档链接当前源码；设计页标明实现状态；学习记录说明证据与适用范围。构建会检查来源路径，但内容正确性仍需要实际运行与人工审阅。</p><a href={sourceMap}>查看文档与源码映射 →</a></div>
        </section>
      </main>
    </Layout>
  );
}
