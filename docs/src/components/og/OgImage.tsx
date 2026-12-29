import type { ReactNode } from "react";
import DocNodeLogo from "@/icons/DocNodeLogo";
import DocSyncLogo from "@/icons/DocSyncLogo";
import { BLUE, GREEN, WHITE } from "@/lib/brand-colors";

// `next/og` draws these with Satori: inline styles only, no hooks, and every
// element with more than one child needs `display: flex`.

const products = {
  docnode: {
    name: "DocNode",
    Logo: DocNodeLogo,
    background: `linear-gradient(135deg, ${GREEN} 0%, #006b2b 100%)`,
  },
  docsync: {
    name: "DocSync",
    Logo: DocSyncLogo,
    background: `linear-gradient(135deg, ${BLUE} 0%, #1e3a9f 100%)`,
  },
};

export type Product = keyof typeof products;

export function isProduct(slug: string | undefined): slug is Product {
  return slug !== undefined && slug in products;
}

function Heading({
  title,
  description,
  width,
  fontSize,
}: {
  title: ReactNode;
  description?: string | undefined;
  width: number;
  fontSize: number;
}) {
  return (
    <div style={{ display: "flex", flexDirection: "column", width }}>
      <div
        style={{
          display: "flex",
          flexWrap: "wrap",
          fontSize,
          fontWeight: 900,
          letterSpacing: "-0.035em",
          lineHeight: 1.05,
        }}
      >
        {title}
      </div>
      {description && (
        <div
          style={{
            marginTop: 28,
            fontSize: 36,
            fontWeight: 500,
            lineHeight: 1.35,
            opacity: 0.85,
          }}
        >
          {description}
        </div>
      )}
    </div>
  );
}

/** For the docs: the color and the logo of the product. */
export function ProductImage({
  product,
  title,
  description,
}: {
  product: Product;
  title: string;
  description?: string | undefined;
}) {
  const { name, Logo, background } = products[product];
  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        justifyContent: "space-between",
        width: "100%",
        height: "100%",
        padding: 72,
        color: WHITE,
        backgroundImage: background,
      }}
    >
      <div
        style={{
          position: "absolute",
          display: "flex",
          top: -40,
          right: -190,
          opacity: 0.16,
        }}
      >
        <Logo color={WHITE} height={710} />
      </div>
      <div style={{ display: "flex", alignItems: "center" }}>
        <Logo color={WHITE} height={64} />
        <div style={{ marginLeft: 20, fontSize: 48, fontWeight: 900 }}>
          {name}
        </div>
      </div>
      <Heading
        title={title}
        description={description}
        width={940}
        fontSize={title.length > 24 ? 80 : 100}
      />
    </div>
  );
}

const TILE = 250;

/** For everything else: the four squares of the DocuKit logo. */
export function SiteImage({
  title,
  description,
}: {
  title: ReactNode;
  description?: string | undefined;
}) {
  const tiles = [
    { product: "docnode", color: GREEN },
    { product: "docsync", color: BLUE },
    { product: "docsync", color: BLUE },
    { product: "docnode", color: GREEN },
  ] as const;
  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        justifyContent: "space-between",
        width: "100%",
        height: "100%",
        padding: 72,
        color: WHITE,
        backgroundColor: "#020617",
        backgroundImage:
          "radial-gradient(circle at 0% 0%, rgba(0, 166, 62, 0.35), transparent 55%), radial-gradient(circle at 60% 110%, rgba(37, 99, 235, 0.45), transparent 60%)",
      }}
    >
      <div style={{ fontSize: 48, fontWeight: 900 }}>DocuKit</div>
      <Heading
        title={title}
        description={description}
        width={650}
        fontSize={typeof title === "string" && title.length > 12 ? 80 : 100}
      />
      <div
        style={{
          position: "absolute",
          top: 65,
          right: -110,
          display: "flex",
          flexWrap: "wrap",
          width: TILE * 2,
          height: TILE * 2,
          borderRadius: 80,
          overflow: "hidden",
        }}
      >
        {tiles.map(({ product, color }, index) => {
          const { Logo } = products[product];
          return (
            <div
              key={index}
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                width: TILE,
                height: TILE,
                backgroundColor: color,
              }}
            >
              <Logo color={WHITE} height={150} />
            </div>
          );
        })}
      </div>
    </div>
  );
}

/** The home page, and the pages without their own image. */
export function DefaultImage() {
  const gradient = {
    color: "transparent",
    backgroundImage: "linear-gradient(90deg, #60a5fa, #10b981)",
    backgroundClip: "text",
  };
  return (
    <SiteImage
      title={
        <div style={{ display: "flex", flexDirection: "column" }}>
          <div>Build</div>
          <div style={gradient}>local-first</div>
          <div>apps, faster.</div>
        </div>
      }
    />
  );
}
