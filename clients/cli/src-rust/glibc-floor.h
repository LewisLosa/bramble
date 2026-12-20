/*
 * Forced into every C file the Linux release compiles (scripts/build-cli.ts), so the binary runs on
 * glibc 2.34, the desktop app's floor too: Ubuntu 22.04, Debian 12, RHEL 9. glibc 2.35 gave hypot
 * a new symbol version, and QuickJS's Math.hypot would otherwise bind to it; this binds it to the
 * one every glibc has. build-cli.ts fails the build if anything else asks for more than 2.34.
 */
#if defined(__linux__) && !defined(__ASSEMBLER__)
#if defined(__aarch64__)
__asm__(".symver hypot,hypot@GLIBC_2.17");
#elif defined(__x86_64__)
__asm__(".symver hypot,hypot@GLIBC_2.2.5");
#endif
#endif
