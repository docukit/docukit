declare module "virtual:demo" {
  // An ambient module cannot have an `import` of a relative path.
  // eslint-disable-next-line @typescript-eslint/consistent-type-imports
  const demo: import("./stage.ts").StageDemo;
  export default demo;
}
