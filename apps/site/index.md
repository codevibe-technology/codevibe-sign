---
layout: home
markdownStyles: false
title: Codevibe Sign docs
titleTemplate: Self-hosted e-signature and Aadhaar eSign
description: 'Docs for Codevibe Sign, source-available e-signature software: send PDFs for signature, seal them with PAdES, verify offline, add Aadhaar eSign, or self-host.'
---

<HomePage>
<template #code>
<div class="vp-doc">

```ts check
import { readFile } from 'node:fs/promises';
import { startSignServer } from '@codevibe_technology/sign-server';

const sign = await startSignServer({
  databaseUrl: process.env.DATABASE_URL!,
  filesDir: './data/files',
  smtp: {
    host: 'smtp.example.com',
    port: 587,
    secure: false,
    user: 'sign',
    pass: process.env.SMTP_PASS!,
    from: 'Sign <sign@example.com>',
  },
  seal: { p12: await readFile('./seal.p12'), passphrase: process.env.SEAL_P12_PASSPHRASE! },
  apiKeys: [process.env.SIGN_API_KEY!],
  publicUrl: 'https://sign.example.com',
});

await sign.listen(3000);
```

</div>
</template>
</HomePage>
