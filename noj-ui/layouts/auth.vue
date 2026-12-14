<template>
  <div class="flex flex-col min-h-screen bg-bg-page bg-tech-grid">
    <a href="#main"
      class="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-[200] focus:bg-bg-panel focus:text-text focus:px-4 focus:py-2 focus:rounded-md focus:shadow-modal">
            跳转到主要内容
        </a>
    <Navbar />
    <main id="main"
      class="flex-1 min-h-[calc(100vh-var(--header-h))] px-4 pt-[calc(var(--header-h)+1.5rem)] pb-8 lg:px-6 lg:pt-[calc(var(--header-h)+3rem)] lg:pb-12 flex flex-col items-center justify-center gap-4">
      <slot />
    </main>
    <FooterBar />
    <DomainCommandPalette />
  </div>
</template>
