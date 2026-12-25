const [flag, file, task, mode, ...extra] = process.argv.slice(2);
if (flag === "--config") {
  if (!file || !task?.trim() || extra.length || (mode && mode !== "--run" && mode !== "--pr") ||
      (task === "--validate" && mode) || task === "--pr" || task === "--run")
    throw Error('node agent.ts --config job.json ("開発方針" [--run | --pr] | --validate)');
  const {readConfig} = await import("./config.ts");
  const job = readConfig(file);
  for (const p of job.projects) console.log(p.id, p.repo, p.start, "→", p.prBase, p.profile);
  if (task === "--validate") {
    const {validateLocal} = await import("./branches.ts");
    job.projects.forEach(validateLocal);
  } else {
    const {runProjects} = await import("./projects.ts");
    await runProjects(job, task, mode);
  }
} else {
  await import("./single.ts");
}
