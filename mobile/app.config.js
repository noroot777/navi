// 应用的配置都在 app.json。这里只补发布时才知道的两样：构建号、开发者团队（scripts/release-ios.mjs 给）。
module.exports = ({ config }) => {
  const { NAVI_IOS_BUILD: build, NAVI_IOS_TEAM: team } = process.env;
  return {
    ...config,
    ios: { ...config.ios, ...(build ? { buildNumber: build } : null), ...(team ? { appleTeamId: team } : null) },
  };
};
