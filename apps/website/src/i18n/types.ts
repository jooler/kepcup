export interface FaqItem {
  q: string;
  a: string;
}

export interface BandPoint {
  title: string;
  body: string;
}

export interface CrewCard {
  title: string;
  body: string;
  /** Screenshot key resolved in HomePage.astro. */
  image: 'team' | 'bench' | 'wiki' | 'extensions';
  imageAlt: string;
}

export interface PlatformCard {
  name: string;
  sub: string;
  href: string;
}

export interface OssLink {
  name: string;
  href: string;
}

export interface ScenarioItem {
  title: string;
  body: string;
}

export interface CompareRow {
  dimension: string;
  kepcup: string;
  assistants: string;
  cloudAgents: string;
}

export interface EnterpriseFeatureGroup {
  title: string;
  body: string;
  points: readonly string[];
}

export interface EnterpriseStep {
  title: string;
  body: string;
}

export interface EnterpriseCompareCard {
  name: string;
  tag: string;
  points: readonly string[];
}

export interface Copy {
  locale: 'en' | 'zh';
  htmlLang: 'en' | 'zh-CN';
  ogLocale: 'en_US' | 'zh_CN';
  metaTitle: string;
  metaDescription: string;
  nav: {
    skip: string;
    docs: string;
    enterprise: string;
    github: string;
    download: string;
    langName: string;
    primary: string;
  };
  hero: {
    eyebrow: string;
    title: string;
    /** Optional visual line breaks for the hero slogan; the plain `title` stays the canonical full string. */
    titleLines?: readonly string[];
    lede: string;
    primary: string;
    secondary: string;
    note: string;
    imageAlt: string;
  };
  scenarios: {
    eyebrow: string;
    title: string;
    lede: string;
    items: readonly ScenarioItem[];
  };
  compare: {
    title: string;
    lede: string;
    disclaimer: string;
    headers: {
      dimension: string;
      kepcup: string;
      assistants: string;
      cloudAgents: string;
    };
    rows: readonly CompareRow[];
  };
  loopBand: {
    title: string;
    body: string;
    points: readonly BandPoint[];
    caption: string;
    imageAlt: string;
  };
  crew: {
    title: string;
    lede: string;
    cards: readonly CrewCard[];
  };
  localBand: {
    title: string;
    body: string;
    points: readonly BandPoint[];
    chips: readonly string[];
  };
  openMind: {
    kicker: string;
    title: string;
    paragraphs: readonly string[];
    cta: string;
  };
  download: {
    title: string;
    lede: string;
    platforms: readonly PlatformCard[];
    more: PlatformCard;
  };
  faq: {
    title: string;
    items: readonly FaqItem[];
  };
  cta: {
    title: string;
    lede: string;
    primary: string;
    secondary: string;
  };
  thanks: {
    body: string;
    ossNote: string;
    names: readonly OssLink[];
  };
  footer: {
    product: string;
    community: string;
    legal: string;
    enterprise: string;
    docs: string;
    releases: string;
    source: string;
    help: string;
    issues: string;
    discussions: string;
    privacy: string;
    terms: string;
    license: string;
    rights: string;
    navLabel: string;
  };
  privacy: {
    title: string;
    updated: string;
    paragraphs: readonly string[];
  };
  terms: {
    title: string;
    updated: string;
    paragraphs: readonly string[];
  };
  notFound: {
    title: string;
    body: string;
    home: string;
  };
  consult: {
    title: string;
    lede: string;
    nameLabel: string;
    namePlaceholder: string;
    nameHint: string;
    salutationLabel: string;
    salutationMr: string;
    salutationMs: string;
    contactLabel: string;
    contactTypeLabel: string;
    contactTypes: {
      phone: string;
      email: string;
      wechat: string;
      qq: string;
    };
    contactPlaceholder: {
      phone: string;
      email: string;
      wechat: string;
      qq: string;
    };
    messageLabel: string;
    messageOptional: string;
    messagePlaceholder: string;
    submit: string;
    submitting: string;
    cancel: string;
    close: string;
    successTitle: string;
    successBody: string;
    successClose: string;
    privacyNote: string;
    errors: {
      nameRequired: string;
      nameTooLong: string;
      contactType: string;
      contactValueRequired: string;
      contactValueInvalid: string;
      messageTooLong: string;
      network: string;
      generic: string;
      rateLimited: string;
    };
  };
  enterprise: {
    metaTitle: string;
    metaDescription: string;
    hero: {
      eyebrow: string;
      title: string;
      lede: string;
      primary: string;
      secondary: string;
      note: string;
    };
    compare: {
      title: string;
      lede: string;
      cards: readonly EnterpriseCompareCard[];
    };
    capabilities: {
      title: string;
      lede: string;
      groups: readonly EnterpriseFeatureGroup[];
    };
    deploy: {
      title: string;
      lede: string;
      steps: readonly EnterpriseStep[];
      note: string;
    };
    scenarios: {
      title: string;
      lede: string;
      items: readonly ScenarioItem[];
    };
    cta: {
      title: string;
      lede: string;
      primary: string;
      secondary: string;
    };
  };
}
