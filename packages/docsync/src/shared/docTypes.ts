import { Doc, type DocConfig, type JsonDoc } from "@docukit/docnode";

/** The app's `DocConfig`s by type: it creates and loads their documents. */
export class DocTypes {
  private _configs = new Map<string, DocConfig>();

  constructor(docConfigs: DocConfig[]) {
    for (const docConfig of docConfigs) {
      const { type } = docConfig;
      if (this._configs.has(type)) {
        throw new Error(`Duplicate doc type: ${type}`);
      }
      this._configs.set(type, docConfig);
    }
  }

  create(type: string, docId: string) {
    return new Doc({ ...this._configOf(type), id: docId });
  }

  /** Loads a stored document. `docId` is the id it is stored with. */
  load(serializedDoc: JsonDoc, docId: string) {
    const config = this._configOf(serializedDoc[0]);
    const doc = Doc.fromJSON({ ...config, id: docId }, serializedDoc);
    doc.forceCommit();
    return doc;
  }

  private _configOf(type: string) {
    const config = this._configs.get(type);
    if (!config) throw new Error(`Unknown type: ${type}`);
    return config;
  }
}
