# What the reader trial actually answered

This review covers the complete 150-question local Qwen reader run at `5c7425a`, before subsequent repairs. Each question counts once. The corpus had 96 fictional drive files, three public-domain novels and four public Census PDFs. No questions from the separate Wikipedia or mixed-source holdouts appear here.

Three independent read-only reviewers examined the individual novels, cross-book comparisons and Census answers respectively. The primary reviewer recomputed the drive results and checked citations and exceptions. Review inputs were the public question, reference answer and locators, final generated answer and each selected excerpt with its file and page. The reference key established the task. Only the returned quotations count as evidence supplied to the writer.

- **Pass** means the cited sources support a reasonable answer to every required part. A different scene or interpretation can qualify. Incidental errors are recorded separately.
- **Partial** means the answer makes supported progress but omits a required link, misattributes a source or goes beyond the supplied evidence.
- **Fail** means a central result is wrong, the explanation is seriously unsupported or the system did not deliver a substantive answer. An honest abstention can still miss the retrieval task.

| Question family | Pass | Partial | Fail | Total |
| --- | ---: | ---: | ---: | ---: |
| Alice | 13 | 2 | 0 | 15 |
| Oz | 9 | 6 | 0 | 15 |
| Pinocchio | 9 | 5 | 1 | 15 |
| Across novels | 5 | 7 | 3 | 15 |
| Census | 19 | 5 | 6 | 30 |
| Shared drive | 57 | 1 | 2 | 60 |
| **Total** | **112** | **26** | **12** | **150** |

The planner marked 132 investigations complete. Answers cited all expected documents in 147 cases. The content review passed 112. These measure different things. This is a development baseline with one review per case, subject to judgment on literary interpretation. It predates the current candidate. Two main-answer passes, G04 and G21, still have citation precision problems and would need correction for release. See [the trial history](LOCAL-TRIAL.md) for the separate highlight checks and later retests.

## Shared drive

For each of 12 projects, the reviewer checked the name-to-record mapping, handover plus the signed delay, certificate validity including the last day, visitor capacity after staff reservations and hypothetical gross receipts at the initial-event price. The earlier proposal is superseded. A date from a nearby parking lot cannot establish the opening date.

| Grade | Cases | Observation |
| --- | --- | --- |
| Pass | D01–02, D04–26, D28–53, D55–60 | Correct main result and required evidence. D30 explicitly marks its back-calculated date as hypothetical. D56 distinguishes the unrelated parking date. Several answers add unnecessary timing detail to capacity questions. |
| Partial | D27 | Correctly rules out entry on June 12 because the permit starts June 13. The handover record is missing, so the answer leaves the other condition unchecked. |
| Fail | D03 | The answer abstains. It retrieved the registration, permit and price but missed the seating record. There are 71 seats and two reserved places, so 69 visitors fit. |
| Fail | D54 | The answer has all three needed records. It declines a conditional calculation because there is no attendance record. The requested maximum is 129 paying seats multiplied by USD 17, or USD 2,193. |

## Census

Recompute resident, overseas and apportionment counts independently. Keep years and measures aligned. A seat delta and a change in the overseas count have distinct meanings. S numbers identify excerpts within an answer only.

| Grade | Cases | Observation |
| --- | --- | --- |
| Pass | G01–05, G07–08, G10–12, G14–16, G19–21, G23, G26, G29 | Requested calculations are supported. G04 mislabels an incidental seat count. G21 overstates what two excerpts contain, while another cited row supplies the requested numbers. Retain both as citation precision regressions. |
| Partial | G13, G22, G25, G28 | Correct calculation, incorrect printed table numbers. G13 and G28 also confuse the combined table with another source. |
| Partial | G17 | The Washington value points to the Oregon row. The right Washington excerpt was available but unused. |
| Fail | G06 | Nevada's measures are reversed. Resident growth was 404,063 and apportionment growth was 399,030. |
| Fail | G09 | Utah's overseas counts are treated as changes. Resident growth was 507,731 and apportionment growth was 504,487. |
| Fail | G18 | Oregon's two measures did not grow equally. Resident growth was 406,182 and apportionment growth was 392,894. |
| Fail | G24 | Michigan's overseas counts are treated as changes. Resident growth was 193,691 and apportionment growth was 172,816. |
| Fail | G27 | Wyoming's comparison is reversed. Resident growth was 13,225 and apportionment growth was 9,419. |
| Fail | G30 | Maryland's counts are mistaken for changes. Resident growth was 403,672 and apportionment growth was 395,349. |

## Single-book questions

| Grade | Cases | Observation |
| --- | --- | --- |
| Pass | A01–08, A10–13, A15, O01–02, O06, O08–09, O11–14, P04–06, P08, P10–11, P13–15 | Includes the justified correction of the examiner’s name in P14 for this edition. |
| Partial | A09 | The Pigeon’s response is present, but Alice’s quoted admission is missing. |
| Partial | A14 | The schedule and pun are present. The excerpts omit what the Mock Turtle agreed to. |
| Partial | O03–05 | The cited passages omit the crushing of the owner, the supposed need to prove oneself or the identity of the person making an offer, respectively. |
| Partial | O07 | The lost heart is supported. Additional statements about the person behind the axe and the ability sought lack support. |
| Partial | O10 | The truck and mice appear, but the evidence omits the Lion aboard the vehicle. |
| Partial | O15 | The action and instructions are present. The excerpt does not identify the speaker. |
| Partial | P01–03 | The answer overcorrects the occupation, infers the timing of resistance from a fragment or misattributes the words prompting an action. |
| Partial | P09 | The woodpeckers’ role does not exclude the Fairy's involvement. |
| Partial | P12 | The shark is supported. The supplied dialogue leaves the speakers unidentified. |
| Fail | P07 | No verified evidence reached the answer for the theatre master’s help to Geppetto. |

## Cross-book comparisons

All fifteen referenced the expected books. Only two matched every prescribed phrase. The five passes include alternatives supported by the supplied material.

| Case | Grade | Evidence judgment |
| --- | --- | --- |
| C01 | Partial | The circus excerpt omits trading the book for entertainment. |
| C02 | Pass | Curiosity and concern for family support the contrast. |
| C03 | Partial | Dorothy's expectations and the surprising effects remain unresolved. |
| C04 | Pass | Universal prizes and punishment of the victim support the comparison. |
| C05 | Fail | A personal quality substitutes for an object already owned. The answer merges ceremonies. |
| C06 | Fail | Self-doubt does not establish another person's disbelief. Separate conversations become one alleged reply. |
| C07 | Pass | The repainting and fitting of spectacles are directly supported. |
| C08 | Partial | The rescue preparations omit how the mice moved the vehicle. |
| C09 | Fail | The answer substitutes a verse for a verdict and invents the place of confinement. |
| C10 | Pass | Oiling and gratitude contrast with walking lessons, escape and return. |
| C11 | Partial | Consequences do not establish the response to a confrontation. |
| C12 | Partial | An apparently empty room does not explain the exposure of Oz. |
| C13 | Partial | The fan and shoes are reasonable examples. The cited Pinocchio episode omits how the transformation could be controlled. |
| C14 | Partial | An irregular race alone cannot establish failure to dry off. |
| C15 | Pass | The three appearances support a defensible alternative reading. |

## Retest discipline

Keep these grades fixed. For each candidate check the same question with no answer hints in the index or prompt. Inspect the selected subject, relationship, spelling, row, units, dates, quotation boundaries and both highlight links. Preserve the first response, a separate retest result and a reason for any changed grade. Keep model comparisons on the same corpus and permission scope. Complete the independent qualification before drawing conclusions about deployment.
