---
유형: 개념
주제: DB
상태: 완료
tags:
  - 트랜잭션
  - 동시성
---
2026년 12월 22일 · @JeaWoong Hwang

> 요약: 동시에 들어온 결과 요청이 서로 다른 식당을 저장하는 문제를 UNIQUE 제약, 비관적 락, 예외 처리 순서로 대응했습니다. 다시 보니 비관적 락은 아직 없는 행을 잠그려 했고, 예외 처리는 실패한 트랜잭션 안에서 재조회했습니다. 이 글은 두 방식이 왜 기대대로 동작하지 않는지 MySQL의 락과 MVCC로 설명하고, 이미 존재하는 부모 행을 트랜잭션의 첫 조회에서 잠그는 개선안을 정리합니다.

## 들어가며

안녕하세요. 백엔드 개발자 황재웅입니다. 우아한테크코스 7기 팀 프로젝트 Pickeat에서 도메인 API와 동시성 처리를 맡았습니다.

동시성 문제를 처음 만나면 보통 "락을 걸면 된다"고 생각합니다. 저도 그랬습니다. 그런데 락을 건 코드를 몇 달 뒤 다시 읽어 보니, 락이 실제로 아무것도 잠그지 못하는 순간이 있었습니다. 이 글은 그 코드를 다시 뜯어보며 정리한 기록입니다.

**이런 분께 도움이 됩니다.** `@Transactional`과 `@Lock`은 써 봤지만, MySQL이 실제로 무엇을 잠그고 무엇을 보여 주는지는 깊게 보지 않은 주니어 백엔드 개발자.

**다루는 내용**

- Check-Then-Act 경쟁 조건이 실제 서비스에서 어떻게 드러나는지
- `FOR UPDATE`, 배타 락, 갭 락, 데드락
- MVCC와 스냅샷, 격리 수준(Repeatable Read와 Read Committed)
- Spring 트랜잭션의 rollback-only
- 락과 스냅샷을 함께 맞추는 개선안

커밋 이력과 코드는 실제 저장소 기준입니다. 4장과 5장의 동작 분석은 MySQL과 Spring의 동작 원리로 추론한 내용이고, 동시성 테스트로 재현하지는 못했습니다. 이 점을 먼저 밝혀 둡니다.

## 배경: 투표 결과는 한 번만 만들어져야 합니다

Pickeat은 여러 사람이 식당 후보에 좋아요를 눌러 함께 먹을 곳을 정하는 투표 서비스입니다. 투표가 끝나면 좋아요가 가장 많은 식당이 결과가 됩니다. **최다 득표가 동점이면 그중 하나를 랜덤으로** 고릅니다.

결과는 별도 테이블에 저장합니다. 픽잇(투표 한 판) 하나에 결과는 하나라는 의도로 `PickeatResult`가 `Pickeat`과 `@OneToOne`으로 연결돼 있습니다.

```
pickeat (투표 한 판)
  id, code, is_active ...
    │ 1
    │ 0..1  (@OneToOne)
pickeat_result (결과)
  id, pickeat_id, restaurant_id, is_tied

restaurant (식당 후보)
  id, pickeat_id, like_count, is_excluded ...
```

투표가 끝나면 참가자들의 화면이 거의 동시에 결과 생성 API(`POST /api/v1/pickeats/{code}/result`)를 호출합니다. 서버 로직은 단순했습니다. **결과가 없으면 만든다.** 이 단순한 로직이 어떤 문제를 낳았을까요?

## 문제: 확인과 생성 사이에 다른 요청이 끼어듭니다

처음 코드는 이랬습니다.

```java
@Transactional
public RestaurantResultResponse createPickeatResult(String code, Long participantId) {
    Pickeat pickeat = getPickeatByCode(code);
    if (pickeatResultRepository.findByPickeat(pickeat).isPresent()) {   // ① 결과 있나?
        throw new BusinessException(PICKEAT_RESULT_ALREADY_EXISTS);
    }
    Restaurant picked = restaurants.getRandomTopRestaurant();           // ② 동점 중 랜덤
    PickeatResult saved = pickeatResultRepository.save(
            PickeatResult.of(pickeat, picked, isTied));                  // ③ INSERT
    return RestaurantResultResponse.from(saved.getRestaurant(), ...);   // ④ 내가 저장한 식당 응답
}
```

- **①** 결과가 이미 있으면 예외를 던집니다.
- **②** 좋아요가 가장 많은 식당들 중 하나를 `Collections.shuffle`로 고릅니다.
- **③** 고른 식당으로 결과 행을 INSERT합니다.
- **④** 방금 자기가 저장한 식당을 응답합니다.

두 요청이 거의 동시에 오면 이렇게 됩니다.

```
A: ① 결과 있나? → 없음
B: ① 결과 있나? → 없음        (A가 아직 저장 전)
A: ② 동점 [X, Y] 중 랜덤 → X
B: ② 동점 [X, Y] 중 랜덤 → Y
A: ③ INSERT (pickeat=43, restaurant=X)
B: ③ INSERT (pickeat=43, restaurant=Y)
A: ④ "X"       B: ④ "Y"
```

확인(①)과 생성(③) 사이에 다른 요청이 끼어드는 이 패턴을 **Check-Then-Act** 경쟁 조건이라고 부릅니다.

> **결과가 덮어씌워지는 건가요?** 아닙니다. 결과는 UPDATE가 아니라 INSERT로 저장되므로 서로 덮어쓰지 않습니다. **행이 두 개 생기고**, 각 요청은 자기가 저장한 식당을 응답합니다. 이후 결과를 한 건으로 가정한 조회(`findByPickeat`, `Optional` 반환)는 두 행을 만나 `IncorrectResultSizeDataAccessException`을 던집니다.

> **조회가 랜덤으로 되는 건가요?** 아닙니다. 같은 조건의 조회는 같은 행을 돌려줍니다. 무작위성은 **생성할 때(②)만** 들어갑니다. 각자 따로 뽑고 따로 저장했기 때문에 결과가 달라진 것입니다.

랜덤 선택 때문에 이 버그는 치명적입니다. "같이 먹을 곳을 하나로 정한다"는 서비스의 약속이 깨지고, 어느 쪽이 진짜 결과인지 정할 기준도 없습니다.

## 그날의 대응: UNIQUE, 응답 약속, 그리고 두 번의 시도

2025년 8월 12일 하루 동안 아래 순서로 코드를 고쳤습니다. 각 단계는 앞 단계가 남긴 빈틈을 메우려는 시도였습니다.

|                                                   |                         |                               |
| ------------------------------------------------- | ----------------------- | ----------------------------- |
| 변경                                                | 해결한 것                   | 남은 빈틈                         |
| 락 제거 후 UNIQUE 위반 예외를 잡아 재조회                       | 진 요청을 예외로 감지해 200을 주려 함 | 5장에서 다룸                       |
| 비관적 락 제거                                          | 모든 요청이 줄 서는 비용을 없앰      | 진 요청 처리를 다시 고민해야 함            |
| 결과 조회에 비관적 락 추가                                   | 진 요청을 기다리게 해서 200을 주려 함 | 4장에서 다룸                       |
| 결과가 있으면 409 대신 200으로 기존 결과 반환, 새로 만들면 201         | 늦게 온 요청도 같은 결과를 받음      | 거의 동시에 온 요청은 둘 다 "없음"을 봄      |
| `pickeat_result.pickeat_id`에 UNIQUE 추가 (코드 리뷰 제안) | 결과가 두 개 생기는 것           | 진 요청의 INSERT가 UNIQUE 위반으로 500 |
| 동점일 때 결과를 랜덤으로 선택                                 | —                       | 이때부터 경쟁 조건이 치명적이 됨            |

여기서 중요한 점이 하나 있습니다. **"결과는 하나"라는 보증은 처음부터 DB의 UNIQUE가 맡았습니다.** 이후의 락과 예외 처리는 데이터를 지키기 위한 것이 아니라, **경쟁에서 진 요청에게 무엇을 돌려줄지**를 정하는 문제였습니다.

- **201/200 응답**은 "누가 요청하든 결과를 받게 한다"는 약속입니다. 원래는 결과가 있으면 409를 던졌습니다.
- **비관적 락**은 그 약속을 "기다려서" 지키려는 방법입니다.
- **예외 처리**는 그 약속을 "부딪힌 뒤 수습해서" 지키려는 방법입니다.

락을 뺀 당시 이유는 "결과는 한 번만 만들면 되는데 모든 요청이 줄을 서는 건 비용"이었습니다. 몇 달 뒤 다시 보니 이 판단은 결과적으로 맞았지만, 이유는 따로 있었습니다.

## 다시 보기 1: 비관적 락은 아직 없는 행을 잠그려 했습니다

비관적 락이 기대대로 동작하지 않은 이유는 **경쟁이 나는 순간 잠글 행이 없었기** 때문입니다. 이 결론을 이해하려면 락의 기초부터 볼 필요가 있습니다.

### 배타 락과 FOR UPDATE

MySQL(InnoDB)의 일반 `SELECT`는 아무것도 잠그지 않습니다. 락을 거는 조회는 따로 있고, 이를 **잠금 조회(locking read)** 라고 부릅니다.

|   |   |   |
|---|---|---|
|락|명령|뜻|
|공유 락 (S)|`SELECT ... FOR SHARE`|읽는 중이니 고치지 마라. 다른 공유 락과는 함께 잡을 수 있음|
|배타 락 (X)|`SELECT ... FOR UPDATE`, `UPDATE`, `DELETE`|곧 내가 고칠 테니 아무도 손대지 마라. 다른 락 요청은 모두 대기|

`FOR UPDATE`는 **읽으면서 동시에 배타 락을 잡는 조회**입니다. 읽은 값을 바탕으로 무언가를 쓸 때, 그 사이 남이 끼어들지 못하게 합니다. 락은 문장이 끝나도 풀리지 않고 **커밋이나 롤백 때 풀립니다.** JPA에서는 `@Lock(LockModeType.PESSIMISTIC_WRITE)`가 `FOR UPDATE`로 바뀌어 나갑니다.

### 당시 코드의 흐름

```
1. SELECT * FROM pickeat WHERE code=?                            (일반 조회)
2. pickeat.deactivate()
3. SELECT * FROM pickeat_result WHERE pickeat_id=43 FOR UPDATE   ← 결과 행에 락
4-a. 있으면 → 기존 결과 반환 (200)
4-b. 없으면 → 랜덤 선택 → INSERT pickeat_result → 201
4. COMMIT → 락 해제
```

의도는 이랬습니다. A가 3번에서 결과 행을 잠그면 B는 A가 끝날 때까지 기다리고, A가 커밋하면 B가 깨어나 A의 결과를 읽습니다.

### 잠글 행이 없을 때 MySQL이 하는 일: 갭 락

배타 락은 **찾은 행**에 붙습니다. 이미 있는 행을 UNIQUE 인덱스로 정확히 찾으면, InnoDB는 그 행 하나만 잠급니다. 그런데 경쟁이 나는 순간은 하필 **결과가 아직 없을 때**입니다. 3번이 찾은 행은 0개이니 배타 락을 붙일 대상이 없습니다.

이때 Repeatable Read의 InnoDB는 행 대신 **그 행이 들어갈 빈 구간**을 잠급니다. 이를 **갭 락(gap lock)** 이라고 부릅니다.

```
pickeat_id 인덱스:  ... 41 ────(빈 구간)──── 45 ...
                            ↑ 43번 결과가 들어갈 자리
FOR UPDATE WHERE pickeat_id=43  →  (41, 45) 구간에 갭 락
```

갭 락의 목적은 "이 구간에 **아무도 넣지 마라**" 하나뿐입니다. 그래서 MySQL 문서에도 적혀 있듯, **여러 트랜잭션이 같은 구간에 갭 락을 동시에 잡을 수 있습니다.** 막히는 건 그 구간에 INSERT하려는 순간입니다. INSERT는 그 전에 **삽입 의도 락(insert intention lock)** 이라는 갭 락을 잡는데, 이것이 남이 가진 갭 락과 충돌합니다.

### 그래서 생기는 데드락

![[assets/락을 걸었는데 왜 안전하지 않았을까 — Pickeat 동시 결과 요청 트러블슈팅/락을 걸었는데 왜 안전하지 않았을까 — Pickeat 동시 결과 요청 트러블슈팅-1.png]]

두 요청이 같은 빈 구간에 갭 락을 함께 잡은 뒤, 각자의 INSERT가 상대의 갭 락에 막혀 순환 대기가 됩니다.

```
A: 3. FOR UPDATE → 행 없음 → 갭 락
B: 3. FOR UPDATE → 행 없음 → 갭 락        ← 배타 락이었다면 여기서 B가 기다렸을 것
A: 4-b. INSERT → B의 갭 락에 막혀 대기
B: 4-b. INSERT → A의 갭 락에 막혀 대기
   A는 B의 커밋을, B는 A의 커밋을 기다리는 순환 = 데드락
InnoDB: 데드락 감지 → B를 강제 롤백 (오류 1213)
A: INSERT 진행 → COMMIT → 201
B: 500
```

중복 저장은 막히지만, B는 기다렸다가 결과를 받는 대신 **실패**합니다. InnoDB는 데드락을 바로 감지하므로 오래 기다리지는 않습니다.

타이밍이 어긋나 A가 INSERT를 먼저 끝낸 뒤 B가 3번에 도착하면, B는 A가 넣은 행(커밋 전이라 잠겨 있음) 앞에서 기다렸다가 정상으로 읽습니다. 결국 **타이밍에 따라 데드락이 납니다.**

### 락을 뺀 진짜 이유

|            |                 |                                      |
| ---------- | --------------- | ------------------------------------ |
|            | 당시 판단           | 다시 보니                                |
| 락을 뺀 이유    | 모든 요청이 줄을 서는 비용 | 대기 비용은 한 픽잇의 참가자 수 정도로 작았음           |
| 진짜 문제      | —               | 잠글 행이 없을 때가 하필 경쟁이 나는 순간이었음          |
| 락을 제대로 쓰려면 | —               | 이미 존재하는 부모 행(`pickeat`)을 잠가야 했음 (6장) |

**비관적 락이라는 방향이 틀린 게 아니라, 잠글 대상을 잘못 골랐습니다.**

## 다시 보기 2: 예외 처리는 실패한 트랜잭션 안에서 수습하려 했습니다

최종 코드는 "부딪히면 남의 결과를 읽어 간다"는 방식입니다.

```java
@Transactional
public PickeatResultCreationResponse createPickeatResult(String code, Long participantId) {
    Pickeat pickeat = getPickeatByCode(code);
    return pickeatResultRepository.findByPickeat(pickeat)
            .map(this::createExistingResultResponse)                 // 200
            .orElseGet(() -> createNewResultWithConcurrencyHandling(pickeat));
}

private PickeatResultCreationResponse createNewResultWithConcurrencyHandling(Pickeat pickeat) {
    try {
        pickeat.deactivate();
        return new PickeatResultCreationResponse(createNewPickeatResult(pickeat), true);  // INSERT → 201
    } catch (DataIntegrityViolationException e) {        // UNIQUE 위반 = 남이 먼저 저장
        return createExistingResultResponse(getPickeatResultByPickeat(pickeat));       // 재조회 → 200
    }
}
```

아이디어는 자연스럽습니다. 그런데 재조회가 **같은 트랜잭션 안**에서 일어나고, 여기에 함정이 두 개 있습니다.

### 함정 1: 재조회가 이긴 결과를 보지 못합니다

이 함정을 이해하려면 MySQL이 데이터를 어떻게 보여 주는지부터 알아야 합니다.

**MVCC(다중 버전 동시성 제어)** 는 행을 고칠 때 이전 버전을 바로 지우지 않고 남겨 두는 방식입니다. 행마다 마지막으로 고친 트랜잭션 번호와 이전 버전으로 가는 포인터가 붙어 있고, 이전 버전은 undo 로그에 사슬처럼 남습니다.

```
포인트 잔액 행 (member_id = 1)
 [최신] balance = 5,000    트랜잭션 120이 고침 (아직 커밋 전)
   ↓
 [이전] balance = 10,000   트랜잭션 110이 고침 (커밋됨)
```

다른 트랜잭션이 이 행을 일반 SELECT로 읽으면, 120은 아직 커밋 전이니 건너뛰고 10,000을 읽습니다. 120이 행을 잠그고 있어도 **기다리지 않습니다.** 이때 "이 시점까지 커밋된 것만 보겠다"는 기준을 **스냅샷**이라고 부릅니다.

> **왜 스냅샷을 쓰나요?** 읽기와 쓰기가 서로 기다리지 않게 하려고입니다. 스냅샷이 없으면 읽을 때마다 락을 걸어야 하고, 누군가 고치는 동안 조회가 전부 멈춥니다. 대신 **읽은 값이 최신이 아닐 수 있다**는 대가가 따릅니다. 그래서 "읽고 판단해서 쓰는" 곳은 따로 다뤄야 합니다.

**격리 수준은 스냅샷을 언제 찍느냐의 차이**로 이해하면 쉽습니다.

|   |   |   |
|---|---|---|
|격리 수준|스냅샷을 찍는 시점|기본값인 DB|
|Read Committed|일반 SELECT를 실행할 **때마다** 새로|PostgreSQL|
|Repeatable Read|트랜잭션의 **첫 일반 SELECT 때 한 번**, 이후 계속 사용|MySQL InnoDB|

하나 더 있습니다. **잠금 조회와 쓰기는 스냅샷이 아니라 최신 데이터를 봅니다.** INSERT할 때의 UNIQUE 검사도 마찬가지입니다. 그렇지 않으면 중복을 막을 수 없기 때문입니다.

Pickeat은 MySQL이고 격리 수준을 바꾼 설정이 없으니 Repeatable Read입니다. 대입해 보면 이렇습니다.

```
B: SELECT pickeat WHERE code=?       ← 첫 일반 SELECT, B의 스냅샷이 찍힘 (t1)
A: INSERT result → COMMIT            (t2)
B: SELECT result                      → 스냅샷(t1) 기준: 없음
B: INSERT result                      → UNIQUE 검사는 최신을 봄: A의 행이 있음 → 중복 오류
B: catch → SELECT result              → 여전히 스냅샷(t1) 기준: 없음
B: PICKEAT_RESULT_NOT_FOUND
```

"넣으려니 이미 있다는데, 다시 보면 없다"는 모순입니다. 같은 트랜잭션이라 스냅샷이 바뀌지 않기 때문입니다.

### 함정 2: 예외를 잡아도 커밋이 실패합니다

`@Transactional`이 붙은 메서드는 Spring 프록시를 거쳐 호출되고, 프록시가 트랜잭션을 열고 닫습니다. 그 안에서 또 `@Transactional` 메서드를 부르면, 기본 전파 설정인 `REQUIRED`에서는 새 트랜잭션을 열지 않고 **바깥 트랜잭션에 참여**합니다. Spring Data JPA의 `save()`도 내부에 `@Transactional`이 붙어 있어 참여자가 됩니다.

참여자에서 예외가 나면, 참여자는 혼자 롤백할 수 없으니 트랜잭션에 **rollback-only(롤백 전용)** 표시를 붙입니다. JPA 표준도 저장 중 예외가 나면 트랜잭션을 롤백 대상으로 표시하도록 정해 두었습니다.

```
createPickeatResult()        [@Transactional → 트랜잭션 시작]
 └ save()                    [@Transactional, REQUIRED → 참여]
     └ INSERT (ID 전략이 IDENTITY라 save 순간 바로 실행) → UNIQUE 위반
     ← rollback-only 표시
 └ catch → 재조회 → 정상 return
프록시: 커밋 시도 → 표시 확인 → 실제로는 롤백 → UnexpectedRollbackException
```

**catch는 예외를 삼킬 뿐, 표시를 지우지 못합니다.** 서비스는 정상 응답을 만들었지만 클라이언트는 500을 받습니다.

> **IDENTITY가 왜 중요한가요?** ID를 DB가 만드는 `IDENTITY` 전략에서는 ID를 알려면 `save()` 순간 INSERT가 나가야 합니다. 그래서 예외가 try 블록 안에서 납니다. INSERT가 커밋 직전에 나가는 전략이었다면 예외가 try 밖에서 나서 catch가 아예 실행되지 않습니다. 어느 쪽이든 실패한 트랜잭션 안에서 수습하는 방식은 성립하기 어렵습니다.

### 정리

```
Repeatable Read(실제 설정) → 함정 1에서 막힘: 재조회 결과 없음
Read Committed였다면       → 함정 1은 통과, 함정 2에서 막힘: 커밋 실패
```

|   |   |
|---|---|
|목표|상태|
|결과는 픽잇당 하나|DB UNIQUE가 지킴|
|진 요청도 같은 결과를 200으로 받음|깨졌을 가능성이 높음 (테스트로 확인하지 못함)|

## 개선: 이미 존재하는 부모 행을 첫 조회에서 잠급니다

### 원칙: 락은 이미 존재하는 것에만 걸 수 있습니다

락은 **경쟁하는 모든 요청이 공통으로 만나는, 이미 존재하는 대상**에 걸어야 합니다. 결과 행은 아직 없지만, 그 부모인 **픽잇 행은 투표가 시작될 때부터 있습니다.** 이미 있는 행을 UNIQUE 인덱스로 정확히 찾으면 InnoDB는 갭 락이 아니라 그 행 하나에 배타 락을 겁니다. 배타 락끼리는 충돌하므로, 두 번째 요청은 조회 단계에서 기다립니다.

> **부모에 공유 락을 걸면 안 되나요?** 안 됩니다. 공유 락끼리는 서로 막지 않아 두 요청이 함께 통과합니다. 줄을 세우는 게 목적이니 배타 락이어야 합니다.

### 함정: 락 앞에 일반 조회가 있으면 안 됩니다

**락과 스냅샷은 서로 다른 장치입니다.** 락은 누가 기다릴지를 정하고, 스냅샷은 일반 SELECT가 무엇을 볼지를 정합니다. 부모에 배타 락을 걸어도, 그 전에 일반 SELECT를 한 번이라도 했다면 스냅샷은 이미 찍혀 있습니다. 그러면 B는 제대로 기다린 뒤에도 옛 스냅샷을 보고 "결과 없음"으로 판단합니다.

|   |   |   |
|---|---|---|
|순서|일반 조회 다음 부모 락|부모 락이 첫 조회|
|B-1|`SELECT pickeat` (일반) → 스냅샷이 찍힘|`SELECT pickeat ... FOR UPDATE` → 대기, 스냅샷 없음|
|B-2|`SELECT pickeat ... FOR UPDATE` → 대기|—|
|A|INSERT → COMMIT|INSERT → COMMIT|
|B-3|`SELECT result` → 옛 스냅샷 → 없음 → UNIQUE 위반|첫 일반 SELECT에서 스냅샷이 찍힘 → A의 결과가 보임|

잠금 조회는 스냅샷을 만들지 않습니다. 그래서 오른쪽에서는 B의 스냅샷이 반드시 A의 커밋 이후에 찍힙니다. B의 첫 일반 SELECT는 락을 얻은 뒤에만 실행되고, 락은 A가 커밋해야 풀리기 때문입니다.

### 고친 코드

```java
// Repository
@Lock(LockModeType.PESSIMISTIC_WRITE)
@Query("select p from Pickeat p where p.code = :code")
Optional<Pickeat> findByCodeForUpdate(@Param("code") PickeatCode code);

// Service
@Transactional
public PickeatResultCreationResponse createPickeatResult(String code, Long participantId) {
    Pickeat pickeat = pickeatRepository.findByCodeForUpdate(new PickeatCode(code))  // 첫 조회 = 부모 배타 락
            .orElseThrow(() -> new BusinessException(ErrorCode.PICKEAT_NOT_FOUND));
    validateParticipantAccessToPickeat(participantId, pickeat);  // 락 이후 첫 일반 SELECT
    return pickeatResultRepository.findByPickeat(pickeat)
            .map(this::createExistingResultResponse)              // 200
            .orElseGet(() -> createNewResult(pickeat));           // 201
}
```

- 첫 조회를 `findByCode`에서 `findByCodeForUpdate`로 바꿔, 락보다 앞서는 일반 SELECT를 없앴습니다.
- `try-catch`와 재조회가 사라집니다. 예외로 분기하지 않습니다.
- **`pickeat_id`의 UNIQUE는 그대로 둡니다.** 락은 순서를 맞추고, UNIQUE는 다른 경로가 락을 빠뜨렸을 때의 최종 보험입니다. UNIQUE가 걸린다면 그것은 버그이니 숨기지 않고 오류로 드러나게 둡니다.

```
A: SELECT pickeat ... FOR UPDATE     → 락 획득
B: SELECT pickeat ... FOR UPDATE     → 대기
C: SELECT result (폴링, 일반 조회)    → 기다리지 않고 "없음"
A: 결과 확인 → 없음 → INSERT → COMMIT → 201 "X"
B: 깨어남 → 결과 확인 → X → 200 "X"
```

> **픽잇에 배타 락을 걸면 폴링 같은 다른 요청도 막히나요?** 일반 조회는 막히지 않습니다. 락을 요청하지 않고 스냅샷을 읽기 때문입니다. 막히는 건 같은 픽잇 행을 잠그거나 고치는 요청, 그리고 그 픽잇을 외래 키로 참조하는 행을 INSERT하는 요청입니다. InnoDB는 외래 키를 검사할 때 부모 행에 공유 락을 걸기 때문입니다. 그마저도 결과 생성이 끝나는 짧은 시간뿐이고, 투표가 끝난 시점이라 이런 쓰기는 거의 없습니다.

### 다른 선택지

|   |   |   |
|---|---|---|
|방법|원리|고려할 점|
|이 메서드만 `READ_COMMITTED`|SELECT마다 새 스냅샷|부모 락은 여전히 필요. 격리 수준은 무엇을 볼지만 바꾸고 줄을 세우지는 않음|
|결과 확인을 `FOR SHARE`로|잠금 조회는 항상 최신 커밋본을 읽음|락 앞의 일반 조회를 없애기 어려울 때|
|결과 행을 미리 만들고 조건부 UPDATE|`WHERE restaurant_id IS NULL`로 한 요청만 성공하고, 변경된 행 수로 승패를 판정|예외가 없음. 대신 스키마와 픽잇 생성 흐름이 바뀜|
|이름 붙인 락 (`GET_LOCK`, Redis)|행과 무관한 약속된 이름을 잠금|모든 경로가 같은 이름을 써야 하는 협조형. 락 해제는 커밋 뒤에 해야 함|
|UNIQUE + 예외 처리|DB 제약이 중복을 막음|재조회를 새 트랜잭션으로 분리하면 성립|

> **이름 붙인 락의 "이름"은 무엇을 잠그나요?** 컬럼도 세션도 아닙니다. DB 서버나 Redis가 관리하는 **문자열 이름표**입니다. `'pickeat:43'`을 누가 쥐고 있는지만 기록하고, 테이블과는 아무 관계가 없습니다. 모두가 같은 이름표를 받고 들어가기로 약속해야 의미가 있고, 이름표 없이 테이블에 접근하는 코드는 막지 못합니다. MySQL `GET_LOCK`은 트랜잭션이 아니라 연결에 묶이므로, 커밋 전에 이름표를 놓으면 다음 요청이 아직 커밋되지 않은 결과를 보지 못합니다.

### PostgreSQL이라면

- 갭 락이 없습니다. 없는 행에 `FOR UPDATE`를 걸면 아무것도 잠기지 않고, 두 요청이 통과한 뒤 한쪽이 UNIQUE 위반으로 실패합니다.
- UNIQUE 위반이 나면 **트랜잭션 전체가 중단**됩니다. 같은 트랜잭션에서 재조회하는 코드는 실행조차 되지 않습니다.
- 예외 없는 생성은 `INSERT ... ON CONFLICT DO NOTHING`, 트랜잭션에 묶인 이름 락은 `pg_advisory_xact_lock`으로 할 수 있습니다.

## 마치며

이번 일을 다시 보며 네 가지를 정리했습니다.

- **락은 존재하는 것에만 걸립니다.** 경쟁은 대개 "아직 없을 때" 납니다. 그때 무엇을 잠글지부터 정해야 합니다.
- **락과 스냅샷은 따로 움직입니다.** 줄을 세우는 일과 최신을 보는 일은 다른 문제이고, 둘 다 맞아야 보호됩니다.
- **예외로 수습한다면 실패한 트랜잭션 밖에서 해야 합니다.** 실패한 트랜잭션은 이미 옛 스냅샷과 롤백 전용 표시를 안고 있습니다.
- **DB가 데이터를 지켜 준다고 응답까지 지켜 주지는 않습니다.** UNIQUE 덕분에 데이터는 깨지지 않았지만, 진 요청이 받는 응답은 아무도 확인하지 않았습니다.

### 남은 일: 동시성 테스트

4장과 5장의 분석은 동작 원리로 추론한 내용이라, 같은 시나리오를 테스트로 재현해 확인해야 합니다.

1. `ExecutorService`와 `CountDownLatch`로 같은 픽잇에 여러 요청을 동시에 출발시킵니다.
2. 테스트 메서드에는 `@Transactional`을 붙이지 않습니다. 요청마다 트랜잭션이 따로 열려야 경쟁이 재현됩니다.
3. 결과 행이 1개인지, 모든 응답이 같은 식당인지, 상태 코드가 201 하나와 나머지 200인지 확인합니다.

같은 테스트를 지금 코드와 개선한 코드에 각각 돌려 결과를 비교하면, 이 글의 분석이 맞는지 숫자로 확인할 수 있습니다.

읽어 주셔서 감사합니다.

## 참고 자료

- [MySQL 8.0 Reference Manual — Locks Set by Different SQL Statements in InnoDB](https://dev.mysql.com/doc/refman/8.0/en/innodb-locks-set.html)
- [MySQL 8.0 Reference Manual — Consistent Nonlocking Reads](https://dev.mysql.com/doc/refman/8.0/en/innodb-consistent-read.html)
- [Pickeat 저장소 (woowacourse-teams/2025-pick-eat)](https://github.com/woowacourse-teams/2025-pick-eat) — 커밋 `b03e1f31`, `bd5030ff`, `1ea01269`, `d13e6b4a`, `9b3067c5`, `bc45dae0`