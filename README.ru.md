<div style="max-width: 1000px; margin: 0 auto;">

<div align="right" style="display: flex; justify-content: space-between; align-items: center; padding-top: 8px;">
  <span><a id="top"></a><a href="docs/donate.md" title="Поддержать проект"><img align="left" width="24" height="24" style="float: none; display: block;" src="docs/images/coffee-button.svg" alt="Поддержать проект"></a></span>
  <span><a href="README.md"><img style="display: inline-block; vertical-align: middle;" src="https://img.shields.io/badge/-English-22252A?style=for-the-badge" height="24" vspace="7" alt="English"></a>&nbsp;<a href="README.ru.md"><img style="display: inline-block; vertical-align: middle;" src="https://img.shields.io/badge/-Русский-15322F?style=for-the-badge" height="24" vspace="7" alt="Русский"></a></span>
</div>

<div align="center">
  <br clear="all">
  <img style="display: block; margin: 18px auto -16px;" src="src/McpHotplug/Resources/MCPHotplug.ico" width="72" height="72" alt="MCP Hotplug">
  <h1 style="margin-top: 0;">MCP Hotplug</h1>

  <h3>Один чат с ИИ. Все ваши программы.</h3>

  <p>
    MCP Hotplug объединяет локальные и удалённые MCP-серверы в одном приложении для Windows.<br>
    Подключите AI-клиент один раз, а затем включайте только нужные серверы.
  </p>

  <p>
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-2ea44f?logo=opensourceinitiative&logoColor=white" alt="MIT License"></a>
    <a href="https://mcp.so/server/MCP-Hotplug/Darek3399"><img src="https://img.shields.io/badge/MCP.so-MCP_Hotplug-f97316?logo=modelcontextprotocol&logoColor=white" alt="MCP Hotplug on MCP.so"></a>
    <a href="https://glama.ai/mcp/servers/Darek3399/MCP-Hotplug"><img src="https://glama.ai/mcp/servers/Darek3399/MCP-Hotplug/badges/score.svg?v=2" alt="MCP Hotplug score on Glama"></a>
  </p>


  <p><a href="https://darek3399.github.io/MCP-Hotplug/ru.html">Официальный сайт</a> · <a href="https://github.com/Darek3399/MCP-Hotplug/releases/latest">Скачать бесплатно</a></p>

  <p><sub>Windows 10/11 · Для локальных десктопных клиентов публичный туннель не нужен</sub></p>
</div>

<p align="center">
  <img src="docs/images/Main_RU.svg" width="900" alt="Главный экран MCP Hotplug">
</p>

## Что решает MCP Hotplug

- Подключите совместимые MCP-серверы (локальные STDIO и удалённые HTTP) через один шлюз. Переключайте серверы, инструменты и пресеты во время работы.
- Сокращайте расход контекста: ИИ получает каталог по запросу, а ненужные инструменты можно отключить.
- Hotplug отслеживает доступность подключённых приложений и восстанавливает связь после их перезапуска. Неудачный вызов может потребовать повторного выполнения.
- **Hotplug Control MCP** позволяет ИИ управлять набором серверов и инструментов с вашего разрешения.
- **Unreal Build MCP** (с версии 1.1.0) позволяет ИИ закрыть редактор, пересобрать C++-проект, запустить Unreal и проверить готовность. Ошибки сборки и блокирующие диалоги требуют внимания.
- Windows-установщик включает Node.js, uvx, Filesystem MCP и Binary MCP. Управляемые дочерние процессы очищаются при остановке сервера.

Примеры областей применения: игровые движки (Unreal Engine, Unity, Godot), 3D и дизайн, CAD, разработка, браузеры и файлы. Для каждой программы нужен совместимый MCP-сервер.

> Для совместимого локального клиента публичный туннель не нужен: `http://127.0.0.1:8004/mcp`.

## Быстрый старт

1. Скачайте установщик со [страницы последнего релиза](https://github.com/Darek3399/MCP-Hotplug/releases/latest). Пакет [WinGet пока ожидает одобрения](https://github.com/microsoft/winget-pkgs/pull/481837).
2. Установите и запустите MCP Hotplug.
3. Откройте вкладку **MCP Services** и добавьте MCP-сервер. Можно вставить конфигурацию из документации сервера.
4. Нажмите **Verify & Add**. Если сервер зависит от закрытого приложения, выберите **Save Without Check**.
5. В настройках MCP-клиента добавьте подключение **Streamable HTTP** и укажите локальный адрес:

   `http://127.0.0.1:8004/mcp`

Если ваш клиент использует JSON-файл конфигурации, добавьте:

```json
{
  "mcpServers": {
    "mcp-hotplug": {
      "type": "http",
      "url": "http://127.0.0.1:8004/mcp"
    }
  }
}
```

<p>
  <img src="docs/images/Settings_RU.svg" width="900" alt="Настройки MCP Hotplug и адреса подключения">
</p>

## Удалённый доступ через Tailscale Funnel

При первоначальной настройке авторизуйте устройство в Tailscale и включите Funnel. После этого используется стабильное имя устройства и адрес Funnel: обычно не нужно снова входить в аккаунт или получать новый URL при каждом запуске Hotplug. Адрес доступен, пока устройство авторизовано и работает, а Funnel включён.

В отличие от временных туннелей, этот адрес не нужно получать заново при каждом запуске. Условия других сервисов туннелирования отличаются; постоянный адрес у некоторых из них может быть доступен только на платном тарифе.

<table>
  <tr>
    <td width="33%" align="center" valign="top">
      <img src="docs/images/Tailscale_Welcome.png" width="100%" alt="Шаг 1: запуск Tailscale">
      <br><b>1. Запустите Tailscale</b>
    </td>
    <td width="33%" align="center" valign="top">
      <img src="docs/images/Tailscale_Device_Connect.png" width="100%" alt="Шаг 2: вход и подключение устройства">
      <br><b>2. Авторизуйте устройство</b>
    </td>
    <td width="33%" align="center" valign="top">
      <img src="docs/images/Tailscale_Funnel.png" width="100%" alt="Шаг 3: включение Tailscale Funnel">
      <br><b>3. Включите Funnel</b>
    </td>
  </tr>
</table>

> **Безопасность:** публичный URL может быть доступен из интернета. Не публикуйте его и включайте Funnel только тогда, когда нужен удалённый доступ.

## Возможности

### Переключайте серверы прямо во время чата

Включайте и выключайте MCP-серверы во время активного диалога, не переподключая клиент вручную.

<p>
  <img src="docs/images/MSP_Servises_RU.svg" width="900" alt="Управление MCP-серверами">
</p>

### Используйте пресеты для разных задач

Сохраните комбинацию серверов как пресет и переключайтесь между наборами для разных сценариев — например, разработки или работы с файлами.

### Подключайте локальные STDIO-серверы

Hotplug объединяет локальные консольные MCP-серверы, запускаемые через `npx`, `uvx`, `python` и другие инструменты, с подключением к общему шлюзу.

### Ограничивайте доступ к папкам

Для встроенных Filesystem MCP и Binary MCP выберите папки, доступные серверу. Выдавайте доступ только к тем каталогам, которые действительно нужны для работы.

### Делегируйте управление ИИ

Включите опциональный сервер `Hotplug Control MCP`, чтобы ИИ мог сам пакетно переключать серверы, категории и инструменты под конкретную задачу. По умолчанию выключен.

### Автоматическая пересборка Unreal Engine

Встроенный Unreal Build MCP запускает цикл закрытия редактора, C++-сборки и повторного запуска. Инструменты `rebuild_project`, `get_build_status`, `get_build_log` и `unreal_editors` позволяют отслеживать результат и диагностировать ошибки. Поддержка встроенной пересборки других движков пока не реализована.

## Как это устроено

<p>
  <img src="docs/images/architecture-ru.svg" width="900" alt="Архитектура MCP Hotplug">
</p>

1. AI-клиент подключается к endpoint MCP Hotplug.
2. Hotplug направляет запросы к включённым MCP-серверам.
3. Локальные серверы могут использовать STDIO, удалённые — HTTP.
4. Удалённый доступ для веб-клиента при необходимости включается отдельно через Tailscale Funnel.

## Инструменты

Hotplug предоставляет три meta-tools — `all_tools`, `call_tool` и `call_tools` — для обнаружения и вызова инструментов подключённых серверов. Это позволяет не передавать клиенту описания всех инструментов сразу. Фактический эффект зависит от клиента и модели.

- **`all_tools`** — возвращает актуальный кэшированный каталог инструментов включённых MCP-серверов, включая `tool_id`, `inputSchema`, статус сервера, `catalog_revision` и компактный список отключённых инструментов `disabled_tools`.
- **`call_tool`** — проверяет аргументы по кэшированной `inputSchema` и направляет вызов целевому серверу по параметрам `tool_id`, `catalog_revision` и `arguments`.
- **`call_tools`** — выполняет до 50 вызовов пакетно: последовательно по умолчанию или параллельно для независимых операций.

Вызывайте `all_tools` без аргументов. Полностью отключённые категории передаются только по имени; в смешанных категориях перечисляются имена отключённых инструментов. Полные схемы включённых вызываемых инструментов сохраняются. Для явной проверки скрытой категории используйте Hotplug Control `list_tools`. Вложенные инструменты сохраняют исходный inspector/dispatcher.

## Безопасность и ограничения

- **Сторонние MCP-серверы** запускаются на вашем компьютере от имени вашего пользователя. Добавляйте только те команды и серверы, которым доверяете.
- **Filesystem MCP и Binary MCP** могут читать, изменять и удалять файлы в разрешённых папках. Не выдавайте доступ ко всему диску без необходимости.
- **Hotplug Control MCP** выключен по умолчанию. Включайте, только если хотите дать ИИ право управлять набором серверов и инструментов.
- **Tailscale Funnel** открывает публичный URL. Funnel не обеспечивает аутентификацию MCP. Не открывайте чувствительные инструменты без подходящих средств контроля доступа.
- **Секреты серверов** — переменные окружения и заголовки авторизации — хранятся локально. Согласно текущей документации проекта, они сохраняются в открытом виде; учитывайте это при работе с ключами и токенами.

Подробнее: [SECURITY.md](SECURITY.md).

## Системные требования

- Windows 10 x64 (1903+) или Windows 11.
- .NET Framework 4.8.
- Установщик для Windows x64 доступен на [странице релизов](https://github.com/Darek3399/MCP-Hotplug/releases/latest).

## Технические сведения

- **Платформа:** Windows.
- **Язык интерфейса:** русский и английский.
- **MCP-транспорты:** STDIO и HTTP.
- **Локальный endpoint:** `http://127.0.0.1:8004/mcp`.
- **Встроенные серверы:** Filesystem MCP, Binary MCP, Unreal MCP, Unreal Build MCP, Hotplug Control MCP.
- **Meta-tools:** `all_tools`, `call_tool` и `call_tools`.
- **Опциональный внешний доступ:** Tailscale Funnel.
- **Управление дочерними процессами:** Windows Job Objects.

## Участие в проекте

Нашли ошибку или хотите предложить улучшение?

- [Создать issue](https://github.com/Darek3399/MCP-Hotplug/issues).
- [Посмотреть исходный код](https://github.com/Darek3399/MCP-Hotplug).

## Лицензия

Проект распространяется под лицензией [MIT](LICENSE).

## Поддержать проект

Если MCP Hotplug оказался вам полезен, можно поддержать разработку:

<p>
  <a href="docs/donate.md">
    <img src="docs/images/coffee-ru.svg" width="500" alt="Поддержать разработку MCP Hotplug">
  </a>
</p>

---

<p align="center">
  <a href="README.md">English</a> ·
  <a href="SECURITY.md">Безопасность</a> ·
  <a href="THIRD_PARTY_NOTICES.md">Сторонние компоненты</a>
</p>

</div>
