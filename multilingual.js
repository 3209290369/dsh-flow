// Shared language patterns for request intent, follow-up/regression routing,
// and plan/acceptance auditing. The file-request parser already accepted
// Chinese, English, Spanish, French, German, Portuguese, Russian, Japanese,
// and Korean; these patterns keep the rest of the workflow consistent.

const latinWord=(words)=>`(?<![\\p{L}\\p{N}_])(?:${words})(?![\\p{L}\\p{N}_])`
const zhEnEsFrDePtRuJaKo=(zh,en,es,fr,de,pt,ru,ja,ko)=>new RegExp(
  `(?:${zh})|${latinWord(en)}|${latinWord(es)}|${latinWord(fr)}|${latinWord(de)}|${latinWord(pt)}|(?:${ru})|(?:${ja})|(?:${ko})`,'iu')

export const continueInput = new RegExp(
  `^(?:好|好的|继续(?:吧|执行|优化|升级|处理|工作|上次的任务)?|接着做|接着来|恢复|再试一次|`+
  `continue|resume|go on|retry|proceed|yes|ok|okay|`+
  `continúa|continua|sigue|seguir|reintenta|sí|si|vale|de acuerdo|`+
  `continue|continuer|reprends|reprendre|réessaye|oui|d'accord|`+
  `weiter(?: machen)?|fortsetzen|erneut versuchen|ja|`+
  `continua|continuar|retoma|tente novamente|sim|`+
  `продолжай|продолжить|продолжи|далее|повтори|да|хорошо|`+
  `続けて|続行|再試行|はい|お願いします|계속(?:해)?|이어서|다시 시도|네|응|좋아)[。！! .…]*$`,'iu')

export const returnTaskInput = new RegExp(
  `^(?:(?:请|帮我|麻烦)?(?:回到|切回|返回|继续|恢复)(?:上一个|上个|前一个|之前的|刚才的)(?:任务|工作|话题)|`+
  `(?:go back to|resume|return to) (?:the )?(?:previous|last|earlier) task|`+
  `(?:vuelve|volver|regresa|regresar) a la (?:tarea|trabajo) (?:anterior|previa|última)|`+
  `(?:reviens|revenir|retourne|retourner) à la (?:tâche|travail) (?:précédente|précédent|dernière)|`+
  `(?:zurück|gehe zurück) zur (?:vorherigen|letzten) aufgabe|`+
  `(?:volte|voltar) para a (?:tarefa|trabalho) (?:anterior|última)|`+
  `(?:вернись|вернуться|возвращайся) к (?:предыдущей|прошлой|последней) задаче|`+
  `(?:前の|直前の)(?:タスク|作業)に戻って|(?:이전|전|직전) (?:작업|태스크)으로 돌아가(?:줘)?)[，,。！!\\s]*(?:(?:继续|接着|continue|continúa|continuer|weiter|continua|продолжай|続けて|계속)[。！! .]*)?$`,'iu')

export const startsTaskInput = new RegExp(
  `^(?:新任务|换个任务|另外一个任务|重新开始|`+
  `new task\\b|start (?:a )?new task|`+
  `nueva tarea|otra tarea|empezar de nuevo|`+
  `nouvelle tâche|autre tâche|recommencer|`+
  `neue aufgabe|andere aufgabe|neu starten|`+
  `nova tarefa|outra tarefa|recomeçar|`+
  `новая задача|другая задача|начать заново|`+
  `新しいタスク|別のタスク|最初から|`+
  `새 작업|새로운 작업|다른 작업|처음부터)`,'iu')

export const followUpStatus = new RegExp(
  `^(?:现在|目前|当前|刚才|刚刚|之前|上面|这些|这次|进展|进度|到哪了|还有|有没有|有什么|为什么|怎么|结果|完成了|做好了|改了|好了吗|哪一步|总结一下|对比一下|继续|接着|再试|复测|验证一下|`+
  `status\\b|what (?:did|changed|else)|how(?:'s| is) it going|any (?:issues|updates)|`+
  `estado\\b|progreso\\b|qué (?:hiciste|cambió)|cómo va|resumen|continúa|revisa|prueba|`+
  `état\\b|progression\\b|qu'as-tu fait|qu'est-ce qui a changé|comment ça va|résumé|continue|vérifie|teste|`+
  `fortschritt\\b|was (?:hast du|hat sich geändert)|wie läuft|zusammenfassung|weiter|prüfe|teste|`+
  `progresso\\b|o que (?:você )?(?:fez|mudou)|como está|resumo|continue|verifique|teste|`+
  `статус|прогресс|что (?:сделано|изменилось)|как дела|итог|продолжай|проверь|протестируй|`+
  `進捗|状況|何をした|何が変わった|どうなった|まとめ|続けて|確認|テスト|`+
  `진행|상태|뭐 했어|무엇이 바뀌었|어떻게 됐|요약|계속|확인|테스트)`,'iu')

export const followUpQuestionTerms = new RegExp(
  `(?:任务|进度|工作|问题|改动|修改|测试|完成|结果|剩下|未验证|哪些文件|还有|`+
  `task|progress|status|issue|change|test|result|remaining|file|`+
  `tarea|progreso|problema|cambio|prueba|resultado|archivo|`+
  `tâche|progression|problème|modification|résultat|fichier|`+
  `aufgabe|fortschritt|problem|änderung|ergebnis|datei|`+
  `tarefa|progresso|problema|alteração|teste|resultado|arquivo|`+
  `задач|прогресс|проблем|изменен|тест|результат|файл|`+
  `タスク|進捗|問題|変更|テスト|結果|ファイル|`+
  `작업|진행|문제|변경|테스트|결과|파일)`,'iu')

export const followUpRetryPrefix = new RegExp(
  `^(?:再|然后|顺便|测试|检查一下|`+
  `run|test|check|verify|try|re-?run|retest|`+
  `prueba|ejecuta|verifica|revisa|`+
  `teste|vérifie|lance|`+
  `prüfe|teste|ausführen|`+
  `проверь|запусти|`+
  `テスト|確認|再試行|`+
  `테스트|확인|다시)`,'iu')

export const restrictedIntent = new RegExp(
  `不(?!正确|一致|匹配|正常|生效|稳定|足|兼容|断|通过的问题)|别(?!名)|勿|禁止|先停|暂停|无需|只读|只看|仅(?!输出|报告|返回)|只改|先问|先确认|假设|如果|如何|示例|跳过|取消测试|`+
  `${latinWord("not|don't|do not|never|skip|without|avoid|stop|only|read-only|no changes")}|`+
  `\\b(?:no (?:ejecutes|modifiques|toques|cambies)|sin|solo|sólo)|\\b(?:ne (?:pas|modifie|touche)|sans|seulement)|\\b(?:nicht|ohne|nur|vermeide|überspringe)|\\b(?:não|sem|somente|só|não (?:execute|modifique))|`+
  `(?:не\\s|без\\s|только|не\\s+(?:запускай|меняй|изменяй))|`+
  `(?:しないで|しない|なし|だけ|のみ|避け|スキップ|中止|禁止)|(?:지\\s*마|하지|없이|만\\s|금지|피하|건너뛰|중지)`,'iu')

export const testIntent = zhEnEsFrDePtRuJaKo(
  '测试|验证|验收|覆盖率',
  'tests?|testing|pytest|coverage|verify|check|run|execute',
  'pruebas?|test|testear|probar|verificar|validar|cobertura|ejecuta',
  'tests?|tester|vérifier|valider|couverture|lance|exécute',
  'tests?|testen|prüfen|überprüfen|validieren|abdeckung|ausführen',
  'testes?|testar|verificar|validar|cobertura|execute',
  'тест\\w*|провер\\w*|покрыти\\w*|запусти\\w*',
  'テスト|試験|検証|確認|カバレッジ|実行',
  '테스트|검증|확인|커버리지|실행')

// Names for test runs, narrower than request verbs such as "verify".
export const testRunIntent = zhEnEsFrDePtRuJaKo(
  '测试|用例', 'tests?|pytest|specs?', 'pruebas?', 'tests?', 'tests?|testen',
  'testes?', 'тест[а-яё]*', 'テスト|試験', '테스트')

export const coverageIntent = zhEnEsFrDePtRuJaKo(
  '覆盖率',
  'coverage',
  'cobertura',
  'couverture',
  'abdeckung|coverage',
  'cobertura',
  'покрыти\\w*',
  'カバレッジ',
  '커버리지')

export const reportingIntent = zhEnEsFrDePtRuJaKo(
  '汇总|总结|报告|说明',
  'summary|report',
  'resumen|resumir|informe|reportar',
  'résumé|résumer|rapport',
  'zusammenfassung|zusammenfassen|bericht',
  'resumo|resumir|relatório',
  'итог\\w*|резюме|отч[её]т\\w*',
  'まとめ|要約|レポート|報告',
  '요약|보고서|보고')

export const codeChangeIntent = zhEnEsFrDePtRuJaKo(
  '修改|改动|编辑|新增|添加|实现|修复|优化|重构|开发|更新|创建|删除',
  'implement|fix|refactor|update|add|create|change|modify|remove|delete',
  'implementa\\w*|corrige\\w*|refactoriza\\w*|actualiza\\w*|añade|agrega\\w*|crea\\w*|cambia\\w*|modifica\\w*|elimina\\w*',
  'implémente\\w*|corrige\\w*|refactorise\\w*|mets à jour|ajoute\\w*|crée\\w*|change\\w*|modifie\\w*|supprime\\w*',
  'implementiere\\w*|behebe\\w*|korrigiere\\w*|refaktoriere\\w*|aktualisiere\\w*|füge\\w*|erstelle\\w*|ändere\\w*|modifiziere\\w*|entferne\\w*|lösche\\w*',
  'implementa\\w*|corrige\\w*|refatora\\w*|atualiza\\w*|adiciona\\w*|cria\\w*|altera\\w*|modifica\\w*|remove\\w*',
  'реализуй\\w*|исправ\\w*|отрефактор\\w*|обнови\\w*|добав\\w*|созда\\w*|измени\\w*|удали\\w*',
  '実装|修正|リファクタ\\w*|更新|追加|作成|変更|削除',
  '구현|수정|리팩터\\w*|업데이트|추가|생성|변경|삭제')

export const dependencyIntent = zhEnEsFrDePtRuJaKo(
  '依赖|关联文件|调用链|相关模块',
  'dependencies',
  'dependencias|archivos relacionados|módulos relacionados',
  'dépendances|fichiers liés|modules associés',
  'abhängigkeiten|verknüpfte dateien|zugehörige module',
  'dependências|arquivos relacionados|módulos relacionados',
  'зависимост\\w*|связанные файлы|связанные модули',
  '依存|関連ファイル|関連モジュール',
  '의존성|관련 파일|관련 모듈')

export const dependencyRestriction = zhEnEsFrDePtRuJaKo(
  '仅(?!输出|返回|回答)|只(?!输出|返回|回答)|不要|禁止|不许|无需|排除|不含|除了|不读|不看',
  'without|only|no dependencies|exclude',
  'sin dependencias|solo|sólo|excluir',
  'sans dépendances|seulement|exclure',
  'ohne abhängigkeiten|nur|ausschließen',
  'sem dependências|somente|só|excluir',
  'без зависимостей|только|исключ\\w*',
  '依存なし|だけ|のみ|除外',
  '의존성 없이|만|제외')

export const compareIntent = zhEnEsFrDePtRuJaKo(
  '对比|比较|区别|差异|不同|差别|一样吗',
  'compare',
  'comparar|compara|diferencia',
  'comparer|compare|différence',
  'vergleichen|vergleiche|unterschied',
  'comparar|compare|diferença',
  'сравн\\w*|разниц\\w*|отличи\\w*',
  '比較|違い|比べ',
  '비교|차이')

export const fileNounIntent = zhEnEsFrDePtRuJaKo(
  '文件|文档|这两份|这两个|这几份|这几个|这份|这俩|这两版|页面|模块|组件|功能|代码|项目|脚本|源码',
  'files?|documents?|modules?|components?|pages?|projects?|scripts?|source',
  'archivos?|documentos?|módulos?|componentes?|páginas?|proyectos?|scripts?|código',
  'fichiers?|documents?|modules?|composants?|pages?|projets?|scripts?|code',
  'dateien?|dokumente?|module|komponenten|seiten|projekte?|skripte?|code',
  'arquivos?|documentos?|módulos?|componentes?|páginas?|projetos?|scripts?|código',
  'файл\\w*|документ\\w*|модул\\w*|компонент\\w*|страниц\\w*|проект\\w*|скрипт\\w*|код',
  'ファイル|文書|モジュール|コンポーネント|ページ|プロジェクト|スクリプト|コード',
  '파일|문서|모듈|컴포넌트|페이지|프로젝트|스크립트|코드')

export const summarizeIntent = zhEnEsFrDePtRuJaKo(
  '总结|汇总|分析|检查|统计|合计|求和|相加|总和|看一下|看看|读一下|修复|排查|优化|调试|定位|重构|实现|解决|修改|补全|解释|梳理|审查',
  'summarize|summarise|analyse|analyze|review|inspect|fix|debug|trace|refactor|explain|optimi[sz]e|resolve|implement',
  'resum\\w*|analiz\\w*|revis\\w*|repar\\w*|corrig\\w*|optimiz\\w*|depur\\w*|refactoriz\\w*|implementa\\w*|explica\\w*|arregl\\w*',
  'résum\\w*|analys\\w*|révis\\w*|corrig\\w*|optimis\\w*|débog\\w*|refactoris\\w*|expliqu\\w*|répar\\w*',
  'zusammenfass\\w*|analysier\\w*|prüf\\w*|korrigier\\w*|optimier\\w*|debugg\\w*|refaktorier\\w*|erklär\\w*|beheb\\w*',
  'resum\\w*|analis\\w*|revis\\w*|corrig\\w*|otimiz\\w*|depur\\w*|refator\\w*|explic\\w*|consert\\w*',
  'резюм\\w*|анализ\\w*|провер\\w*|исправ\\w*|оптимиз\\w*|отлад\\w*|рефактор\\w*|объясн\\w*',
  'まとめ|要約|分析|確認|チェック|修正|最適化|デバッグ|リファクタ\\w*|説明',
  '요약|분석|확인|검토|수정|최적화|디버그|리팩터\\w*|설명')

export const shortReadIntent = new RegExp(
  `^(?:请|帮我|再|继续|直接|麻烦)*(?:对比|比较|有啥区别|有什么区别|哪里不同|区别在哪|总结|汇总|分析|检查|修复|排查|优化|调试|定位|看看|统计|`+
  `compare|summar(?:ize|ise)|analyse|analyze|review|inspect|fix|debug|trace|refactor|explain|`+
  `comparar|resumir|analizar|revisar|corregir|explicar|`+
  `comparer|résumer|analyser|vérifier|corriger|expliquer|`+
  `vergleichen|zusammenfassen|analysieren|prüfen|korrigieren|erklären|`+
  `comparar|resumir|analisar|revisar|corrigir|explicar|`+
  `сравни(?:ть)?|проанализируй|проверь|исправь|объясни|`+
  `比較|確認|チェック|修正|説明|`+
  `비교|확인|검토|수정|설명)(?:一下|下|呢|吗)?[？?。！!]*$`,'iu')

export const skipReadingIntent = zhEnEsFrDePtRuJaKo(
  '不准|不允许|不想|别看|不打开|不访问|不检查|别检查|别访问|别打开|不可读取|不要|别读|不用|无需|禁止|不许|不读|不看|不需要|先别|暂不|勿|示例|举例|假设|如果|能否|如何|仅讨论|只看文件名',
  "not|never|avoid|without|don't|do not|skip|read-only",
  'no (?:lees|leer|abras|abrir|revisar)|sin leer|solo|sólo|evitar|ejemplo',
  'ne (?:lis|pas|ouvre)|sans lire|seulement|éviter|exemple',
  'nicht (?:lesen|öffnen)|ohne zu lesen|nur|vermeiden|beispiel',
  'não (?:leia|leias|abrir)|sem ler|somente|só|evitar|exemplo',
  'не (?:читай|открывай)|без чтения|только|избегай|пример',
  '読まないで|読まない|開かないで|だけ|のみ|避け|例',
  '읽지 마|읽지마|열지 마|만|제외|예시')

export const noReadExtraIntent = new RegExp(
  `不要|不用|不读|不需要|禁止|无需|勿|示例|假如|如果|如何|怎么用|文件名|隐私|密码|密钥|敏感|别(?:读|打开|看|访问|检查)|仅(?:看|列|讨论)|`+
  `не (?:читай|открывай|нужно)|без чтения|пример|`+
  `読まない|開かない|例|`+
  `읽지 마|열지 마|예시`,'iu')

export const uiSemanticIntent = zhEnEsFrDePtRuJaKo(
  '界面|体验|文档|样式|语义|性能|视觉|易用',
  'interface|experience|documentation|style|semantics?|performance|visual|usability',
  'interfaz|experiencia|documentación|estilo|semántica|rendimiento|visual|usabilidad',
  'interface|expérience|documentation|style|sémantique|performance|visuel|utilisabilité',
  'oberfläche|benutzererfahrung|dokumentation|stil|semantik|leistung|visuell|benutzerfreundlichkeit',
  'interface|experiência|documentação|estilo|semântica|desempenho|visual|usabilidade',
  'интерфейс\\w*|опыт\\w*|документац\\w*|стил\\w*|семантик\\w*|производительност\\w*|визуальн\\w*|удобств\\w*',
  'インターフェース|画面|体験|ドキュメント|スタイル|意味|性能|視覚|使いやすさ',
  '인터페이스|화면|경험|문서|스타일|의미|성능|시각|사용성')

export const acceptanceAndReportingIntent = zhEnEsFrDePtRuJaKo(
  '完成|添加|增加|实现|检查|验证|执行|运行|修复|修改|优化|测试|更新|并且|然后|接着|以及|和',
  'and|complete|add|implement|check|verify|execute|run|fix|modify|update|optimize|test',
  'y|completar|añadir|implementar|verificar|ejecutar|corregir|modificar|actualizar|optimizar|probar',
  'et|terminer|ajouter|implémenter|vérifier|exécuter|corriger|modifier|mettre à jour|optimiser|tester',
  'und|abschließen|hinzufügen|implementieren|prüfen|ausführen|korrigieren|ändern|aktualisieren|optimieren|testen',
  'e|concluir|adicionar|implementar|verificar|executar|corrigir|modificar|atualizar|otimizar|testar',
  'и|завершить|добавить|реализовать|проверить|выполнить|исправить|изменить|обновить|оптимизировать|тестировать',
  'そして|完了|追加|実装|確認|実行|修正|変更|更新|最適化|テスト|と',
  '그리고|완료|추가|구현|확인|실행|수정|변경|업데이트|최적화|테스트|및')

export const testLabelIntent = zhEnEsFrDePtRuJaKo(
  '测试|验证|验收',
  'tests?|verify|verification',
  'pruebas?|test|verificar|validación',
  'tests?|tester|vérifier|validation',
  'tests?|testen|prüfen|validierung',
  'testes?|testar|verificar|validação',
  'тест\\w*|провер\\w*|валидац\\w*',
  'テスト|検証|確認',
  '테스트|검증|확인')

export const directoryOrAllIntent = zhEnEsFrDePtRuJaKo(
  '目录|文件夹|全部|所有',
  'directory|directories|folder|folders|all',
  'directorio|carpeta|todos|todas',
  'dossier|répertoire|tous|toutes',
  'verzeichnis|ordner|alle',
  'diretório|pasta|todos|todas',
  'каталог\\w*|папк\\w*|все',
  'ディレクトリ|フォルダ|すべて|全部',
  '디렉터리|폴더|전부|모두')
