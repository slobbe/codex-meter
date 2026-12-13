# UI, preferences, and accessibility

Review Shell UI and preferences separately. Use the [GNOME HIG](https://developer.gnome.org/hig/) primarily for GTK applications. Do not impose application layouts on Shell menus.

- **Shell:** Check native controls, panel and menu interactions, notification frequency, symbolic icons, and empty, loading, and error states.
- **Preferences:** Check [preferences guidance](https://gjs.guide/extensions/development/preferences.html), GTK and Libadwaita controls, grouping, labels, descriptions, and whether changes affect the intended setting.
- **Accessibility:** Check [accessible names and descriptions](https://gjs.guide/extensions/development/accessibility.html), keyboard navigation, focus order and restoration, and whether status depends on color alone.
- **Localization:** Check gettext coverage, plural forms, placeholders, consistent terminology, and layout with longer translations.
- **Presentation:** Check text scaling, legibility, contrast, and light and dark themes. Distinguish visible defects from checks that need a live session.

For each problem, identify the affected task and the smallest change that lets the user complete it. Do not recommend extra UI without a demonstrated need.
